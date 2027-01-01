/**
 * Native DSH Go v2 views (`accent: "app"` so colors follow the user's App theme).
 *
 * - Vocab panel opens straight into full open-source wordbook selection
 *   when empty, and into a zero-token FSRS v4.5 flashcard deck when populated.
 * - Library tab supports search, status filter chips, and 20-item pagination for
 *   decks up to 30,000 words.
 * - Memory panel keeps a calm emptyState + inline settings, backup/restore &
 *   author feedback sections so background LLM calls stay opt-in (off by default).
 */
import { formatAdaptiveBadge } from './adaptive.mjs'
import { isMistakeDueForRetest, mistakeRetrievabilityPct } from './mistake-srs.mjs'
import { formatInterval } from './srs.mjs'
import { wordPackOptions } from './wordbooks.mjs'

const isEn = (locale) => typeof locale === 'string' && locale.toLowerCase().startsWith('en')

function shortText(text, maxChars) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxChars) return s
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`
}

function supportsV2Layout(caps) {
  if (!Array.isArray(caps?.components)) return true
  const set = new Set(caps.components)
  return (
    set.has('tabs') &&
    set.has('collapsible') &&
    set.has('emptyState') &&
    set.has('form') &&
    set.has('textField') &&
    set.has('chips') &&
    set.has('toggle')
  )
}

export function isMemoryEmpty(store) {
  const s = store.getStats()
  return s.records === 0 && s.activeMistakes === 0 && s.resolvedMistakes === 0 && !s.hasContext
}

export function isVocabEmpty(store) {
  return store.getStats().vocabCount === 0
}

// ── Composer strip (<= 24 chars) ────────────────────────────────────────────

export function buildStripData(stats, locale, opts = {}) {
  const en = isEn(locale)
  const studyEnabled = opts.studyEnabled !== false
  if (!studyEnabled) {
    return {
      text: shortText(
        en ? `Paused · W:${stats.vocabCount} E:${stats.activeMistakes}` : `已暂停 · 词${stats.vocabCount} · 错${stats.activeMistakes}`,
        24,
      ),
    }
  }
  if (stats.records === 0 && stats.activeMistakes === 0 && stats.vocabCount === 0) {
    return { text: en ? 'Study Buddy' : '学习搭子 · 点开背词' }
  }
  if (en) {
    return { text: shortText(`W:${stats.vocabCount} E:${stats.activeMistakes} N:${stats.records}`, 24) }
  }
  const full = `词${stats.vocabCount} · 错${stats.activeMistakes} · 记${stats.records}`
  return { text: shortText(full, 24) }
}

// ── Tool cards (v2, accent: "app", read-only, <= 8 KiB) ─────────────────────

export function rememberToolCard(value) {
  if (!value || !value.ok) {
    return {
      v: 2,
      accent: 'app',
      type: 'stack',
      title: '没存下来',
      style: { card: 'surface', padding: 'M', gap: 'S' },
      children: [
        { type: 'badge', text: '未保存', tone: 'bad' },
        { type: 'text', text: shortText(value?.message || '没存下来，再试一次。', 120), style: { size: 'body' } },
      ],
    }
  }
  const meta = {
    record: { title: '已记住这次学习', badge: '学习记录', tone: 'good' },
    mistake: { title: '已记入错因本', badge: '错因本', tone: 'warn' },
    mistake_review: { title: '已更新错因曲线', badge: '错因复测', tone: 'info' },
    handoff: { title: '已记下衔接点', badge: '对话衔接', tone: 'good' },
    vocab: { title: '已加入词本', badge: '词本', tone: 'info' },
  }[value.kind] || { title: '已保存', badge: '学习搭子', tone: 'good' }

  const children = [
    { type: 'badge', text: meta.badge, tone: meta.tone },
    {
      type: 'text',
      text: shortText(value.headline || value.message || '已保存在手机本地。', 120),
      style: { size: 'body', weight: 'medium', maxLines: 2 },
    },
  ]
  if (value.detail) {
    children.push({
      type: 'text',
      text: shortText(value.detail, 200),
      tone: 'muted',
      style: { size: 'caption', maxLines: 3 },
    })
  }
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title: meta.title,
    style: { card: 'surface', padding: 'M', gap: 'S' },
    children,
  }
}

export function recallToolCard(value) {
  const rec = value?.stats?.records ?? 0
  const err = value?.stats?.activeMistakes ?? 0
  const voc = value?.stats?.vocabCount ?? 0
  const summaryFallback = `词本 ${voc} · 待改错因 ${err} · 记录 ${rec}`
  const children = [
    {
      type: 'text',
      text: summaryFallback,
      spans: [
        { text: '词本 ', color: 'gray' },
        { text: String(voc), color: 'accent', weight: 'semibold', mono: true },
        { text: ' · 错因 ', color: 'gray' },
        { text: String(err), color: err > 0 ? 'amber' : 'gray', weight: 'semibold', mono: true },
        { text: ' · 记录 ', color: 'gray' },
        { text: String(rec), color: 'accent', weight: 'semibold', mono: true },
      ],
      style: { size: 'caption' },
    },
  ]
  if (value?.mistakes?.length) {
    children.push({
      type: 'list',
      items: value.mistakes.slice(0, 4).map((m) => ({
        title: shortText(m.title, 36),
        subtitle: m.subject || undefined,
        trailing: `${m.count || 1}次`,
        icon: 'bug',
      })),
    })
  } else if (value?.contextPreview) {
    children.push({
      type: 'text',
      text: shortText(value.contextPreview, 200),
      style: { size: 'body', maxLines: 4 },
    })
  } else {
    children.push({
      type: 'text',
      text: '还没攒下记录，正常聊天刷题或点「背单词」就能开始。',
      tone: 'muted',
      style: { size: 'caption' },
    })
  }
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title: `学习记忆 · ${err} 条待改错因`,
    style: { card: 'surface', padding: 'M', gap: 'S' },
    children,
  }
}

export function vocabToolCard(value) {
  const children = []
  if (value?.message) {
    children.push({
      type: 'text',
      text: shortText(value.message, 140),
      style: { size: 'body', weight: 'medium', maxLines: 2 },
    })
  }
  if (Array.isArray(value?.words) && value.words.length) {
    children.push({
      type: 'list',
      items: value.words.slice(0, 5).map((w) => ({
        title: shortText(w.word, 32),
        subtitle: w.mnemonic ? shortText(w.mnemonic, 46) : shortText(w.meaning || '', 46) || undefined,
        trailing: w.flagged ? '红旗' : w.lapses > 0 ? `忘${w.lapses}次` : undefined,
        icon: w.flagged ? 'flag' : 'book',
        tone: w.flagged ? 'warn' : undefined,
      })),
    })
  }
  if (children.length === 0) {
    children.push({
      type: 'text',
      text: '词本还是空的，点下方「背单词」选个词包就能开背。',
      tone: 'muted',
      style: { size: 'caption' },
    })
  }
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title: shortText(value?.headline || '词本', 40),
    style: { card: 'surface', padding: 'M', gap: 'S' },
    children,
  }
}

// ── Shared form builders ────────────────────────────────────────────────────

function buildMistakeForm(en) {
  return {
    type: 'form',
    submit: 'add-mistake',
    submitLabel: en ? 'Save note' : '记下来',
    children: [
      {
        type: 'textField',
        label: en ? 'Mistake cause' : '错因（一句话）',
        bind: 'data.mistakeForm.title',
        placeholder: en ? 'e.g. Forgot boundary change' : '例：换元后忘了改上下限',
        required: true,
        maxLength: 80,
      },
      {
        type: 'textField',
        label: en ? 'Subject / Topic (optional)' : '学科 / 主题（选填）',
        bind: 'data.mistakeForm.subject',
        placeholder: en ? 'Math, English, Coding…' : '数学、英语、编程…',
        maxLength: 40,
      },
      {
        type: 'textField',
        label: en ? 'How to avoid it (optional)' : '下次怎么避坑（选填）',
        bind: 'data.mistakeForm.detail',
        multiline: true,
        maxLines: 3,
        maxLength: 400,
      },
    ],
  }
}

function buildSettingsForm(en) {
  return {
    type: 'form',
    submit: 'save-settings',
    submitLabel: en ? 'Save settings' : '保存设置',
    children: [
      {
        type: 'toggle',
        label: en ? 'Study mode in this chat' : '当前对话开启学习模式',
        bind: 'data.settingsForm.sessionStudyMode',
      },
      {
        type: 'toggle',
        label: en ? 'Enable study mode by default' : '新对话默认开启学习模式',
        bind: 'data.settingsForm.defaultStudyMode',
      },
      {
        type: 'toggle',
        label: en ? 'Auto-archive each turn (uses tokens)' : '轮末自动归档（默认关，耗少量额度）',
        bind: 'data.settingsForm.autoArchive',
      },
      {
        type: 'toggle',
        label: en ? 'Auto-refresh profile when idle (uses tokens)' : '空闲自动整理画像（默认关，耗少量额度）',
        bind: 'data.settingsForm.autoConsolidate',
      },
    ],
  }
}

function buildAddWordForm(en) {
  return {
    type: 'form',
    submit: 'add-word',
    submitLabel: en ? 'Add to deck' : '加入词本',
    children: [
      {
        type: 'textField',
        label: en ? 'Term / Word' : '词条',
        bind: 'data.addWordForm.word',
        placeholder: en ? 'Word, phrase, or concept' : '英语、日语或专业概念都行',
        required: true,
        maxLength: 80,
      },
      {
        type: 'textField',
        label: en ? 'Meaning (optional)' : '释义（选填）',
        bind: 'data.addWordForm.meaning',
        placeholder: en ? 'Short meaning' : '简单写个中文意思',
        maxLength: 200,
      },
      {
        type: 'textField',
        label: en ? 'Memory hook (optional)' : '助记（选填）',
        bind: 'data.addWordForm.mnemonic',
        placeholder: en ? 'Root, story, or sound hook' : '谐音、词根或一句话联想',
        maxLength: 200,
      },
    ],
  }
}

function splitLongText(text, maxChars = 1800) {
  const s = String(text || '').trim()
  if (!s) return []
  if (s.length <= maxChars) return [s]
  const chunks = []
  let rest = s
  while (rest.length > maxChars) {
    const slice = rest.slice(0, maxChars)
    const cut = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf('。'), slice.lastIndexOf('；'), slice.lastIndexOf('. '))
    const pos = cut >= Math.floor(maxChars * 0.4) ? cut + 1 : maxChars
    chunks.push(rest.slice(0, pos).trim())
    rest = rest.slice(pos).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

function parseContextSections(rawContext) {
  const text = String(rawContext || '').trim()
  if (!text) return []
  const lines = text.split(/\r?\n/)
  const sections = []
  let currentHeading = ''
  let currentBody = []
  const flush = () => {
    const body = currentBody.join('\n').trim()
    if (currentHeading || body) {
      sections.push({ heading: currentHeading, bodyParts: splitLongText(body, 1800) })
    }
    currentHeading = ''
    currentBody = []
  }
  for (const line of lines) {
    const m = line.match(/^#{1,3}\s+(.+?)\s*$/)
    if (m) {
      flush()
      currentHeading = m[1].trim()
    } else {
      currentBody.push(line)
    }
  }
  flush()
  return sections
}

function buildFeedbackForm(en) {
  return {
    type: 'form',
    submit: 'submit-feedback-github',
    submitLabel: en ? 'Submit feedback' : '提交 / 生成反馈',
    children: [
      {
        type: 'chips',
        label: en ? 'Feedback type' : '反馈类型',
        bind: 'data.feedbackForm.kind',
        options: [
          { label: en ? 'Bug' : 'Bug 反馈', value: 'bug' },
          { label: en ? 'Idea' : '体验建议', value: 'feature' },
          { label: en ? 'Word fix' : '词库纠错', value: 'vocab' },
        ],
        required: true,
      },
      {
        type: 'chips',
        label: en ? 'Submit via' : '提交方式',
        bind: 'data.feedbackForm.channel',
        options: [
          { label: en ? 'Open GitHub' : '打开 GitHub 提交', value: 'github' },
          { label: en ? 'Copy only (no login)' : '仅复制给作者（免登录）', value: 'copy' },
        ],
        required: true,
      },
      {
        type: 'textField',
        label: en ? 'Details / steps to reproduce' : '问题描述 / 复现步骤',
        bind: 'data.feedbackForm.detail',
        placeholder: en
          ? 'What happened and how to reproduce it?'
          : '简单说说哪里不对劲、点了什么按钮触发的',
        multiline: true,
        maxLines: 4,
        maxLength: 800,
      },
      {
        type: 'toggle',
        label: en ? 'Include anonymous version & counts' : '附带匿名运行信息（版本号/数量，不含隐私）',
        bind: 'data.feedbackForm.includeDiag',
      },
    ],
  }
}

function buildBackupCard(en, canPick) {
  const items = [{ label: en ? 'Backup all data' : '备份全部数据', icon: 'save', action: 'backup-data' }]
  if (canPick) {
    items.push({ label: en ? 'Restore backup' : '从备份恢复', icon: 'download', action: 'pick-backup' })
  }
  return {
    type: 'stack',
    style: { card: 'surface', padding: 'M', gap: 'S' },
    children: [
      {
        type: 'text',
        text: en ? 'Local data & backup' : '数据存储与防丢备份',
        style: { size: 'body', weight: 'semibold' },
      },
      {
        type: 'text',
        text: en
          ? 'Stored locally in $DSH_HOME/data/dsh-go-study/vault/. Updating the plugin keeps all data; export a backup before uninstalling or switching phones.'
          : '数据保存在本机独立目录（升级插件不会丢）。卸载 App 或换机前，建议点一次「备份全部数据」存到下载目录。',
        tone: 'muted',
        style: { size: 'caption' },
      },
      { type: 'actions', items },
    ],
  }
}

function buildFeedbackCard(en) {
  return {
    type: 'stack',
    style: { card: 'outlined', padding: 'M', gap: 'S' },
    children: [
      {
        type: 'text',
        text: en ? 'Feedback & bug report' : '给作者反馈 / 提 Bug',
        style: { size: 'body', weight: 'semibold' },
      },
      buildFeedbackForm(en),
      {
        type: 'actions',
        items: [
          { label: en ? 'Copy template' : '复制诊断模板', icon: 'copy', action: 'copy-feedback', style: 'plain' },
          { label: en ? 'View issues' : '查看已知问题', icon: 'link', action: 'open-issues-page', style: 'plain' },
        ],
      },
    ],
  }
}

function buildPackForm(en, locale, submitLabel) {
  return {
    type: 'form',
    submit: 'load-pack',
    submitLabel,
    children: [
      {
        type: 'chips',
        label: en ? 'Choose a full wordbook' : '选择一本完整词书（整本可用，无需分批领）',
        bind: 'data.packForm.pack',
        options: wordPackOptions(locale),
        required: true,
      },
    ],
  }
}

function buildEditHookForm(en) {
  return {
    type: 'form',
    submit: 'edit-mnemonic',
    submitLabel: en ? 'Save hook' : '保存我的钩子',
    children: [
      {
        type: 'textField',
        label: en ? 'My memory hook' : '自定义记忆钩子',
        bind: 'data.editHookForm.mnemonic',
        placeholder: en ? 'Root, sound hook, or visual contrast (12-38 chars)' : '词根拆解、谐音画面或近形对比（12-38字）',
        multiline: true,
        maxLines: 3,
        maxLength: 200,
        required: true,
      },
    ],
  }
}

function buildFsrsSettingsForm(en) {
  return {
    type: 'form',
    submit: 'save-fsrs-settings',
    submitLabel: en ? 'Save pacing' : '保存复习节奏',
    children: [
      {
        type: 'toggle',
        label: en ? 'Adaptive anti-avalanche MPC (v3.1)' : '防雪崩智能控量（MPC v3.1）',
        bind: 'data.fsrsForm.adaptivePacing',
      },
      {
        type: 'chips',
        label: en ? 'Daily time budget' : '每日学习时长预算',
        bind: 'data.fsrsForm.dailyBudgetMinutes',
        options: [
          { label: en ? '10 min' : '10 分', value: '10' },
          { label: en ? '15 min' : '15 分', value: '15' },
          { label: en ? '20 min' : '20 分', value: '20' },
          { label: en ? '30 min' : '30 分', value: '30' },
        ],
        required: true,
      },
      {
        type: 'chips',
        label: en ? 'Daily new-word cap' : '每日新词上限',
        bind: 'data.fsrsForm.dailyNewLimit',
        options: [
          { label: en ? '10 / day' : '10 词', value: '10' },
          { label: en ? '15 / day' : '15 词', value: '15' },
          { label: en ? '20 / day' : '20 词', value: '20' },
          { label: en ? '30 / day' : '30 词', value: '30' },
          { label: en ? '50 / day' : '50 词', value: '50' },
        ],
        required: true,
      },
      {
        type: 'chips',
        label: en ? 'Target retention' : '目标记忆保留率',
        bind: 'data.fsrsForm.fsrsRetention',
        options: [
          { label: en ? '85% Easy' : '85% 轻松', value: '0.85' },
          { label: en ? '90% Balanced' : '90% 均衡', value: '0.90' },
          { label: en ? '95% Sprint' : '95% 冲刺', value: '0.95' },
        ],
        required: true,
      },
    ],
  }
}

function buildSearchForm(en) {
  return {
    type: 'form',
    submit: 'search-vocab',
    submitLabel: en ? 'Filter' : '搜索筛选',
    children: [
      {
        type: 'textField',
        label: en ? 'Search deck' : '搜词条 / 释义 / 助记',
        bind: 'data.searchForm.query',
        placeholder: en ? 'Keyword (leave empty for all)' : '输入关键词，留空看全部',
        maxLength: 60,
      },
      {
        type: 'chips',
        label: en ? 'Status' : '状态筛选',
        bind: 'data.searchForm.filter',
        options: [
          { label: en ? 'All' : '全部', value: 'all' },
          { label: en ? 'Due' : '待复习', value: 'due' },
          { label: en ? 'Flagged' : '红旗', value: 'flagged' },
          { label: en ? 'Mastered' : '已掌握', value: 'mastered' },
        ],
      },
    ],
  }
}

// ── Native panel 1: Study Memory, Errors & Settings ─────────────────────────

function formatMistakeSubtitle(m, en, nowMs) {
  const parts = []
  if (m.subject) parts.push(m.subject)
  if (m.category) parts.push(m.category)
  const count = Number(m.count) || 1
  if (isMistakeDueForRetest(m, nowMs)) {
    const pct = mistakeRetrievabilityPct(m, nowMs)
    parts.push(
      en
        ? pct !== null
          ? `Due retest · ${pct}%`
          : 'Due retest'
        : pct !== null
          ? `到期复测 · 保持${pct}%`
          : '到期复测',
    )
  } else if ((Number(m.relapse_count) || 0) > 0) {
    parts.push(en ? `Relapsed ${m.relapse_count}x · ${count}x` : `复发${m.relapse_count}次 · 累计${count}次`)
  } else {
    parts.push(en ? `${count}x` : `已犯 ${count} 次`)
  }
  return shortText(parts.join(' · '), 64)
}

function formatMistakeDetailLine(m, en) {
  const parts = []
  if (m.first_divergence) parts.push(en ? `Err: ${m.first_divergence}` : `错在：${m.first_divergence}`)
  if (m.check_cue) parts.push(en ? `Cue: ${m.check_cue}` : `避坑：${m.check_cue}`)
  if (parts.length) return shortText(parts.join(' ｜ '), 120)
  return m.detail ? shortText(m.detail, 120) : ''
}

function formatTrackingTrailing(m, en, nowMs) {
  if (m.status === 'stable') return en ? 'Stable' : '已稳固'
  const due = Number(m.due_at) || 0
  if (due > nowMs) {
    return en ? `${formatInterval(due - nowMs, 'en-US')}` : `${formatInterval(due - nowMs, 'zh-CN')}后测`
  }
  return en ? 'Soon' : '待抽测'
}

export function memoryPanelData(store, locale, scope = {}, uiState = {}) {
  const en = isEn(locale)
  const nowMs = Date.now()
  const stats = store.getStats()
  const settings = store.getSettings()
  const sessionStudyMode = store.isStudySession(scope?.sessionId)
  const rawContext = store.getLearnerContext()
  const contextText = rawContext
    ? rawContext.trim()
    : en
      ? 'Not summarized yet. Chat a few rounds and tap Refresh whenever you like.'
      : '还没生成画像。聊几轮或记完错因后点「整理最新记忆」，新对话就会自动记住你。'

  const insights = typeof store.getMistakeInsights === 'function' ? store.getMistakeInsights(nowMs) : null
  const mistakeInsightText = insights
    ? (en ? insights.summaryEn : insights.summaryZh) || ''
    : ''

  const mistakes = store.listMistakes({ status: 'active', limit: 30 })
  const mistakeItems = mistakes.slice(0, 10).map((m) => ({
    title: shortText(m.title, 34),
    subtitle: formatMistakeSubtitle(m, en, nowMs),
    trailing: isMistakeDueForRetest(m, nowMs) ? (en ? 'Retest' : '复测') : (en ? `${m.count}x` : `${m.count}次`),
    icon: isMistakeDueForRetest(m, nowMs) ? 'repeat' : 'bug',
    tone: isMistakeDueForRetest(m, nowMs) || m.count >= 3 ? 'warn' : undefined,
    action: { id: 'practice-mistake', args: { id: m.id, title: shortText(m.title, 34) } },
  }))
  const moreMistakeItems = mistakes.slice(6, 30).map((m) => ({
    title: shortText(m.title, 34),
    subtitle: formatMistakeSubtitle(m, en, nowMs),
    trailing: isMistakeDueForRetest(m, nowMs) ? (en ? 'Retest' : '复测') : (en ? `${m.count}x` : `${m.count}次`),
    icon: isMistakeDueForRetest(m, nowMs) ? 'repeat' : 'bug',
    tone: isMistakeDueForRetest(m, nowMs) || m.count >= 3 ? 'warn' : undefined,
    action: { id: 'practice-mistake', args: { id: m.id, title: shortText(m.title, 34) } },
  }))

  const trackingMistakes = store.listMistakes({ status: 'tracking', limit: 12 })
  const trackingMistakeItems = trackingMistakes.map((m) => {
    const pct = mistakeRetrievabilityPct(m, nowMs)
    const hl = Math.round((Number(m.half_life_days) || 3) * 10) / 10
    return {
      title: shortText(m.title, 34),
      subtitle: shortText(
        en
          ? `Half-life ${hl}d${pct !== null ? ` · Retention ${pct}%` : ''} · Tap to retest`
          : `半衰期 ${hl} 天${pct !== null ? ` · 保持 ${pct}%` : ''} · 点一下抽测`,
        60,
      ),
      trailing: formatTrackingTrailing(m, en, nowMs),
      icon: m.status === 'stable' ? 'check' : 'clock',
      tone: m.status === 'stable' ? 'good' : undefined,
      action: { id: 'practice-mistake', args: { id: m.id, title: shortText(m.title, 34) } },
    }
  })

  const handoffs = typeof store.listHandoffs === 'function' ? store.listHandoffs(3) : []
  const handoffItems = handoffs.map((h) => ({
    title: shortText([h.subject, h.topic].filter(Boolean).join(' · ') || (en ? 'Progress' : '进度衔接'), 32),
    subtitle: shortText(
      [
        h.stuck_at ? (en ? `Stuck: ${h.stuck_at}` : `卡：${h.stuck_at}`) : '',
        h.breakthrough ? (en ? `Click: ${h.breakthrough}` : `通：${h.breakthrough}`) : '',
      ]
        .filter(Boolean)
        .join(' → '),
      72,
    ),
    icon: 'bookmark',
  }))

  const records = store.listRecords({ limit: 20 })
  const recordItems = records.map((r) => ({
    title: shortText(r.topic || r.subject_label || (en ? 'Study note' : '学习记录'), 28),
    subtitle: shortText(r.summary, 64),
    trailing: String(r.occurred_on || r.received_at || '').slice(5, 10),
    icon: 'note',
  }))
  const deletableRecordItems = records.map((r) => ({
    title: shortText(r.topic || r.subject_label || (en ? 'Study note' : '学习记录'), 28),
    subtitle: shortText(r.summary, 52),
    trailing: uiState?.pendingDeleteRecordId === r.record_id ? (en ? 'Confirm?' : '待确认') : (en ? 'Delete' : '删除'),
    icon: 'delete',
    tone: 'warn',
    action: { id: 'request-delete-record', args: { id: r.record_id } },
  }))

  const modeBadge = sessionStudyMode ? (en ? 'Active' : '学习中') : en ? 'Paused' : '本对话已暂停'
  const heroFallback = en
    ? `${modeBadge} · ${stats.activeMistakes} errors · ${stats.records} notes · ${stats.vocabCount} words`
    : `${modeBadge} · 待改 ${stats.activeMistakes} · 记录 ${stats.records} · 词 ${stats.vocabCount}`
  const heroSpans = en
    ? [
        { text: `${modeBadge} · `, color: sessionStudyMode ? 'accent' : 'gray', weight: 'semibold' },
        { text: String(stats.activeMistakes), color: stats.activeMistakes > 0 ? 'amber' : 'gray', weight: 'semibold', mono: true },
        { text: ' errors · ', color: 'gray' },
        { text: String(stats.records), color: 'accent', weight: 'semibold', mono: true },
        { text: ' notes · ', color: 'gray' },
        { text: String(stats.vocabCount), color: 'accent', weight: 'semibold', mono: true },
        { text: ' words', color: 'gray' },
      ]
    : [
        { text: `${modeBadge} · `, color: sessionStudyMode ? 'accent' : 'gray', weight: 'semibold' },
        { text: '错因 ', color: 'gray' },
        { text: String(stats.activeMistakes), color: stats.activeMistakes > 0 ? 'amber' : 'gray', weight: 'semibold', mono: true },
        { text: ' · 记录 ', color: 'gray' },
        { text: String(stats.records), color: 'accent', weight: 'semibold', mono: true },
        { text: ' · 词 ', color: 'gray' },
        { text: String(stats.vocabCount), color: 'accent', weight: 'semibold', mono: true },
      ]

  return {
    records: stats.records,
    activeMistakes: stats.activeMistakes,
    vocabCount: stats.vocabCount,
    heroFallback,
    heroSpans,
    contextText,
    pendingText: settings.auto_consolidate
      ? stats.pendingReview > 0
        ? en
          ? `${stats.pendingReview} note(s) waiting for idle refresh`
          : `有 ${stats.pendingReview} 条新记录，空闲时会自动整理`
        : en
          ? 'Profile is up to date'
          : '画像已是最新'
      : en
        ? 'Auto-refresh is off (zero background tokens)'
        : '自动整理已关闭（不后台耗额度，需要时手动点）',
    mistakeInsightText,
    mistakeItems,
    moreMistakeItems,
    trackingMistakeItems,
    handoffItems,
    recordItems,
    deletableRecordItems,
    mistakeForm: {
      title: '',
      subject: '',
      detail: '',
    },
    settingsForm: {
      sessionStudyMode,
      defaultStudyMode: settings.default_study_mode,
      autoArchive: settings.auto_archive,
      autoConsolidate: settings.auto_consolidate,
    },
    feedbackForm: {
      kind: 'bug',
      channel: 'github',
      detail: '',
      includeDiag: true,
    },
  }
}

function legacyMemoryView(en) {
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: en ? 'Errors' : '错因', value: { $: 'data.activeMistakes' } },
          { type: 'metric', label: en ? 'Notes' : '记录', value: { $: 'data.records' } },
          { type: 'metric', label: en ? 'Words' : '词本', value: { $: 'data.vocabCount' } },
        ],
      },
      { type: 'callout', tone: 'info', text: { $: 'data.contextText' } },
      {
        type: 'actions',
        items: [
          { label: en ? 'Refresh' : '整理最新记忆', icon: 'sparkle', action: 'consolidate' },
          { label: en ? 'Copy' : '复制摘要', icon: 'copy', action: 'copy-summary' },
        ],
      },
      { type: 'list', items: { $: 'data.mistakeItems' } },
      { type: 'list', items: { $: 'data.recordItems' } },
    ],
  }
}

export function memoryPanelView(storeOrScope, scopeOrCaps, maybeCaps, maybeUiState = {}) {
  const hasStore = storeOrScope && typeof storeOrScope.getStats === 'function'
  const store = hasStore ? storeOrScope : null
  const caps = hasStore ? maybeCaps : scopeOrCaps
  const uiState = hasStore ? (maybeUiState || {}) : {}
  const en = isEn(caps?.locale)
  const nowMs = Date.now()

  const canPick = Boolean(caps?.features?.includes?.('files'))

  if (!supportsV2Layout(caps)) return legacyMemoryView(en)

  const memoryEmpty = Boolean(store && isMemoryEmpty(store))
  const allActiveMistakes = store && !memoryEmpty ? store.listMistakes({ status: 'active', limit: 30 }) : []
  const trackingMistakes = store && !memoryEmpty ? store.listMistakes({ status: 'tracking', limit: 12 }) : []
  const insights = store && !memoryEmpty && typeof store.getMistakeInsights === 'function'
    ? store.getMistakeInsights(nowMs)
    : null
  const hasInsight = Boolean(insights && (insights.summaryZh || insights.summaryEn))
  // 控制详卡数量最多 6 张，保证重载场景下整棵 Panel 远低于 120 节点预算
  const topMistakes = allActiveMistakes.slice(0, 6)
  const hasMoreMistakes = allActiveMistakes.length > 6
  const pendingDeleteMistakeId = uiState.pendingDeleteMistakeId || ''
  const pendingDeleteRecordId = uiState.pendingDeleteRecordId || ''
  const hasHandoffs = Boolean(store && typeof store.listHandoffs === 'function' && store.listHandoffs(1).length > 0)

  const mistakeTabChildren = memoryEmpty
    ? [
        {
          type: 'emptyState',
          icon: 'book',
          title: en ? 'Quiet until you need it' : '默认零打扰，随时记错题',
          message: en
            ? 'Background model calls are off by default. Tap Log error after a question, or switch to Settings on the top-right.'
            : '后台自动调用默认关闭（不偷烧额度）。聊完题点「记错题」即可归档，右上角「设置」随时可开。',
          action: {
            label: en ? 'Archive this chat' : '整理刚才聊的题',
            icon: 'sparkle',
            action: 'archive-now',
          },
        },
        {
          type: 'collapsible',
          label: en ? 'Add one manually?' : '想手动补记一条？',
          expanded: false,
          children: [buildMistakeForm(en)],
        },
      ]
    : [
        ...(hasInsight
          ? [
              {
                type: 'text',
                text: { $: 'data.mistakeInsightText' },
                tone: 'muted',
                style: { size: 'caption' },
              },
            ]
          : []),
        {
          type: 'collapsible',
          label: en ? 'Add a mistake' : '手动补记一条',
          expanded: false,
          children: [buildMistakeForm(en)],
        },
        ...(topMistakes.length
          ? topMistakes.map((m) => {
              const count = Number(m.count) || 1
              const detailLine = formatMistakeDetailLine(m, en)
              const confirmingDelete = pendingDeleteMistakeId === m.id
              const cardChildren = [
                {
                  type: 'text',
                  text: shortText(m.title, 40),
                  style: { size: 'body', weight: 'semibold', maxLines: 2 },
                },
                {
                  type: 'text',
                  text: formatMistakeSubtitle(m, en, nowMs),
                  tone: isMistakeDueForRetest(m, nowMs) ? 'warn' : 'muted',
                  style: { size: 'caption' },
                },
              ]
              if (detailLine) {
                cardChildren.push({
                  type: 'text',
                  text: detailLine,
                  style: { size: 'caption', maxLines: 3 },
                })
              }
              if (confirmingDelete) {
                cardChildren.push({
                  type: 'text',
                  text: en ? `Delete "${shortText(m.title, 20)}"?` : `确定删除「${shortText(m.title, 18)}」吗？`,
                  tone: 'warn',
                  style: { size: 'caption', weight: 'semibold' },
                })
                const confirmItems = [
                  {
                    label: en ? 'Yes, delete' : '是，确认删除',
                    icon: 'delete',
                    action: { id: 'confirm-delete-mistake', args: { id: m.id } },
                  },
                  {
                    label: en ? 'No, keep' : '否，保留',
                    icon: 'check',
                    style: 'plain',
                    action: { id: 'cancel-delete-mistake', args: { id: m.id } },
                  },
                ]
                if (count > 1) {
                  confirmItems.push({
                    label: en ? '-1 only' : '仅减 1 次',
                    icon: 'history',
                    style: 'plain',
                    action: { id: 'decrement-mistake', args: { id: m.id } },
                  })
                }
                cardChildren.push({ type: 'actions', items: confirmItems })
              } else {
                cardChildren.push({
                  type: 'actions',
                  items: [
                    {
                      label: en ? 'Practice' : '出同类题',
                      icon: 'sparkle',
                      action: { id: 'practice-mistake', args: { id: m.id, title: shortText(m.title, 34) } },
                    },
                    {
                      label: en ? 'Fixed' : '已改掉',
                      icon: 'check',
                      action: { id: 'resolve-mistake', args: { id: m.id } },
                    },
                    {
                      label: en ? 'Del' : '删',
                      icon: 'delete',
                      style: 'plain',
                      action: { id: 'request-delete-mistake', args: { id: m.id } },
                    },
                  ],
                })
              }
              return {
                type: 'stack',
                style: { card: 'surface', padding: 'M', gap: 'S' },
                children: cardChildren,
              }
            })
          : [
              {
                type: 'text',
                text: en
                  ? 'No urgent mistakes right now. Tracked items stay below.'
                  : '当前没有待攻克错因，巩固中的条目在下方遗忘曲线追踪中。',
                tone: 'muted',
                style: { size: 'caption' },
              },
            ]),
        ...(hasMoreMistakes
          ? [
              {
                type: 'text',
                text: en ? 'More active mistakes (tap to practice)' : '更多待改错因（点一下出同类题）',
                tone: 'muted',
                style: { size: 'caption' },
              },
              { type: 'list', items: { $: 'data.moreMistakeItems' } },
            ]
          : []),
        ...(trackingMistakes.length
          ? [
              {
                type: 'collapsible',
                label: en
                  ? `Consolidating (${trackingMistakes.length} · curve tracking)`
                  : `巩固防复发（${trackingMistakes.length} 条 · 曲线追踪）`,
                expanded: topMistakes.length === 0,
                children: [{ type: 'list', items: { $: 'data.trackingMistakeItems' } }],
              },
            ]
          : []),
      ]

  const rawProfile = store ? store.getLearnerContext() : ''
  const profileSections = parseContextSections(rawProfile)
  const profileCardChildren = profileSections.length
    ? profileSections.flatMap((sec) => {
        const nodes = []
        if (sec.heading) {
          nodes.push({
            type: 'text',
            text: shortText(sec.heading, 120),
            style: { size: 'body', weight: 'semibold' },
          })
        }
        for (const chunk of sec.bodyParts || []) {
          nodes.push({
            type: 'text',
            text: chunk,
            style: { size: 'body' },
          })
        }
        return nodes
      })
    : [{ type: 'text', text: { $: 'data.contextText' }, style: { size: 'body' } }]
  profileCardChildren.push({ type: 'text', text: { $: 'data.pendingText' }, tone: 'muted', style: { size: 'caption' } })

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    style: { gap: 'M' },
    children: [
      {
        type: 'stack',
        style: { card: 'tinted', background: 'accent', padding: 'M', gap: 'S' },
        children: [
          {
            type: 'text',
            text: en ? 'Study Buddy' : '学习搭子',
            style: { size: 'subtitle', weight: 'semibold' },
          },
          {
            type: 'text',
            text: { $: 'data.heroFallback' },
            spans: { $: 'data.heroSpans' },
            style: { size: 'caption' },
          },
        ],
      },
      {
        type: 'tabs',
        items: [
          {
            label: en ? 'Errors' : '错因本',
            children: mistakeTabChildren,
          },
          {
            label: en ? 'Memory' : '记忆',
            children: [
              ...(hasHandoffs
                ? [
                    {
                      type: 'stack',
                      style: { card: 'surface', padding: 'M', gap: 'S' },
                      children: [
                        {
                          type: 'text',
                          text: en ? 'Last chat handoff' : '上次衔接（新对话自动记住）',
                          style: { size: 'body', weight: 'semibold' },
                        },
                        { type: 'list', items: { $: 'data.handoffItems' } },
                      ],
                    },
                  ]
                : []),
              {
                type: 'stack',
                style: { card: 'surface', padding: 'M', gap: 'S' },
                children: profileCardChildren,
              },
              {
                type: 'actions',
                items: [
                  { label: en ? 'Refresh' : '整理最新记忆', icon: 'sparkle', action: 'consolidate' },
                  { label: en ? 'Copy' : '复制摘要', icon: 'copy', action: 'copy-summary' },
                ],
              },
              { type: 'divider', size: 'S' },
              {
                type: 'text',
                text: en ? 'Recent study notes' : '近期学习记录',
                style: { size: 'body', weight: 'semibold' },
              },
              { type: 'list', items: { $: 'data.recordItems' } },
              {
                type: 'collapsible',
                label: en ? 'Delete mis-tapped notes' : '删除误记记录',
                expanded: Boolean(pendingDeleteRecordId),
                children: [
                  ...(pendingDeleteRecordId
                    ? [
                        {
                          type: 'text',
                          text: en ? 'Delete this note permanently?' : '确定删除这条学习记录吗？',
                          tone: 'warn',
                          style: { size: 'caption', weight: 'semibold' },
                        },
                        {
                          type: 'actions',
                          items: [
                            {
                              label: en ? 'Yes, delete' : '是，确认删除',
                              icon: 'delete',
                              action: { id: 'confirm-delete-record', args: { id: pendingDeleteRecordId } },
                            },
                            {
                              label: en ? 'No, keep' : '否，保留',
                              icon: 'check',
                              style: 'plain',
                              action: { id: 'cancel-delete-record', args: { id: pendingDeleteRecordId } },
                            },
                          ],
                        },
                      ]
                    : [
                        {
                          type: 'text',
                          text: en ? 'Tap a note below to confirm deletion.' : '点下面任意一条后会弹出“是/否”二次确认。',
                          tone: 'muted',
                          style: { size: 'caption' },
                        },
                      ]),
                  { type: 'list', items: { $: 'data.deletableRecordItems' } },
                ],
              },
            ],
          },
          {
            label: en ? 'Settings' : '设置',
            children: [
              buildSettingsForm(en),
              {
                type: 'text',
                text: en
                  ? 'Background tasks strip thinking tokens and skip casual chats.'
                  : '后台任务自动关闭思考档位，并先用本地规则跳过闲聊和纯代码对话。',
                tone: 'muted',
                style: { size: 'caption' },
              },
              buildBackupCard(en, canPick),
              buildFeedbackCard(en),
            ],
          },
        ],
      },
    ],
  }
}

// ── Native panel 2: FSRS Flashcards, 30,000-word Library & Multi-app Import ──

export function vocabPanelData(store, locale, uiState = {}) {
  const en = isEn(locale)
  const settings = store.getSettings()
  const stats = store.getStats()
  const anki = store.listVocab({ limit: 1 }).anki_summary
  const ankiSource = store.getAnkiSource()
  const queueInfo = store.getFlashcardQueue({ preferredWord: uiState.currentWord || '', locale })
  const current = queueInfo.current
  const intervals = queueInfo.intervals
  const progress = queueInfo.progress
  const searchQuery = String(uiState.searchQuery || '')
  const searchFilter = String(uiState.searchFilter || 'all')
  const pageResult = store.queryVocab({
    query: searchQuery,
    filter: searchFilter,
    page: Number(uiState.page) || 1,
    pageSize: 20,
  })

  const formatWordItem = (w) => ({
    title: shortText(w.word, 30),
    subtitle: shortText(
      [w.phonetic ? `/${w.phonetic}/` : '', w.meaning, w.mnemonic ? (en ? `Hook: ${w.mnemonic}` : `助记：${w.mnemonic}`) : '']
        .filter(Boolean)
        .join(' ｜ ') || (en ? 'Tap to review' : '点一下切到闪卡'),
      64,
    ),
    trailing: w.flagged
      ? en
        ? 'Flag'
        : '红旗'
      : w.style_sample
        ? en
          ? 'Style'
          : '样本'
        : w.lapses > 0
          ? en
            ? `${w.lapses}x`
            : `忘${w.lapses}次`
          : (w.srs?.reps ?? w.mastery ?? 0) > 0
            ? en
              ? 'OK'
              : '已学'
            : '',
    icon: w.flagged ? 'flag' : w.style_sample ? 'star' : 'book',
    tone: w.flagged ? 'warn' : undefined,
    action: { id: 'focus-word', args: { word: w.word } },
  })

  const remainingToday = queueInfo.dueReviewCount + queueInfo.dueNewCount
  const totalTodayTarget = Math.max(1, progress.todayReviewed + remainingToday)
  const todayProgressValue = queueInfo.todayDone ? totalTodayTarget : progress.todayReviewed
  const todayProgressLabel = en ? 'Today progress' : '今日进度'
  const todayProgressCaption = en
    ? `${progress.todayReviewed}/${totalTodayTarget} (${Math.round((todayProgressValue / totalTodayTarget) * 100)}%)`
    : `${progress.todayReviewed}/${totalTodayTarget}`

  const plan = progress.adaptivePlan
  const tomorrow = progress.tomorrowPreview
  const interventionRegimes = new Set(['emergency_brake', 'soft_damp', 'recovery_floor', 'slew_ramp'])
  const hasCompactPacing = settings.adaptive_pacing && plan && interventionRegimes.has(plan.regime)

  const progressBandText = en
    ? `Today ${progress.todayReviewed}/${totalTodayTarget} · Rev ${queueInfo.dueReviewCount} · New ${queueInfo.dueNewCount} · ${progress.streak}d${hasCompactPacing ? ` · Cap ${progress.todayBaseLimit}` : ''}`
    : `今日 ${progress.todayReviewed}/${totalTodayTarget} · 复习 ${queueInfo.dueReviewCount} · 新词 ${queueInfo.dueNewCount} · 连胜 ${progress.streak}天${hasCompactPacing ? ` · 控量${progress.todayBaseLimit}` : ''}`
  const progressBandSpans = en
    ? [
        { text: 'Today ', color: 'gray' },
        { text: `${progress.todayReviewed}/${totalTodayTarget}`, color: 'accent', weight: 'semibold', mono: true },
        { text: ' · Rev ', color: 'gray' },
        { text: String(queueInfo.dueReviewCount), color: 'teal', weight: 'semibold', mono: true },
        { text: ' · New ', color: 'gray' },
        { text: String(queueInfo.dueNewCount), color: 'blue', weight: 'semibold', mono: true },
        { text: ' · ', color: 'gray' },
        { text: `${progress.streak}d`, color: 'green', weight: 'semibold', mono: true },
        ...(hasCompactPacing
          ? [
              { text: ' · Cap ', color: 'gray' },
              { text: String(progress.todayBaseLimit), color: 'amber', weight: 'semibold', mono: true },
            ]
          : []),
      ]
    : [
        { text: '今日 ', color: 'gray' },
        { text: `${progress.todayReviewed}/${totalTodayTarget}`, color: 'accent', weight: 'semibold', mono: true },
        { text: ' · 复习 ', color: 'gray' },
        { text: String(queueInfo.dueReviewCount), color: 'teal', weight: 'semibold', mono: true },
        { text: ' · 新词 ', color: 'gray' },
        { text: String(queueInfo.dueNewCount), color: 'blue', weight: 'semibold', mono: true },
        { text: ' · 连胜 ', color: 'gray' },
        { text: `${progress.streak}天`, color: 'green', weight: 'semibold', mono: true },
        ...(hasCompactPacing
          ? [
              { text: ' · 控量', color: 'amber', weight: 'semibold' },
              { text: String(progress.todayBaseLimit), color: 'amber', weight: 'semibold', mono: true },
            ]
          : []),
      ]

  const isCurrentNew =
    current &&
    (current.srs?.state || 'new') === 'new' &&
    (Number(current.srs?.reps ?? current.mastery) || 0) === 0 &&
    (Number(current.srs?.lapses ?? current.lapses) || 0) === 0 &&
    !current.last_reviewed_at
  const retrText = queueInfo.currentRetr !== null ? `${queueInfo.currentRetr}%` : ''
  const cardBadgeParts = []
  const cardBadgeSpans = []
  if (current) {
    if (isCurrentNew) {
      cardBadgeParts.push(en ? 'New card' : '新词')
      cardBadgeSpans.push({ text: en ? 'New' : '新词', color: 'blue', weight: 'semibold', background: 'blue' })
    } else {
      const revLabel = en
        ? retrText
          ? `Review · R ${retrText}`
          : 'Review'
        : retrText
          ? `复习 · 保持率 ${retrText}`
          : '复习'
      cardBadgeParts.push(revLabel)
      const revColor = queueInfo.currentRetr !== null && queueInfo.currentRetr < 75 ? 'amber' : 'teal'
      cardBadgeSpans.push({ text: revLabel, color: revColor, weight: 'semibold', background: revColor })
    }
    if (current.flagged) {
      cardBadgeParts.push(en ? 'Flagged' : '红旗')
      cardBadgeSpans.push({ text: ' · ', color: 'gray' })
      cardBadgeSpans.push({ text: en ? 'Flagged' : '红旗', color: 'amber', weight: 'semibold', background: 'amber' })
    }
    if (current.style_sample) {
      cardBadgeParts.push(en ? 'Style sample' : '风格样本')
      cardBadgeSpans.push({ text: ' · ', color: 'gray' })
      cardBadgeSpans.push({ text: en ? 'Style' : '★ 风格样本', color: 'violet', weight: 'semibold', background: 'violet' })
    }
  }
  const cardBadgeText = cardBadgeParts.join(' · ') || (en ? 'Flashcard' : '闪卡')

  const rawHook = current && current.mnemonic ? shortText(current.mnemonic, 160) : ''
  const cardMnemonic = rawHook
    ? en
      ? `Hook: ${rawHook}`
      : `记忆钩子：${rawHook}`
    : en
      ? 'No hook yet. Open Card tools below to generate or ask AI.'
      : '暂无助记，点下方「卡片工具」可一键生成或让聊天AI帮记。'
  const cardMnemonicSpans = rawHook
    ? [
        {
          text: en ? 'Hook ' : '记忆钩子 ',
          color: current?.mnemonic_source === 'user' ? 'green' : 'accent',
          weight: 'semibold',
          background: current?.mnemonic_source === 'user' ? 'green' : 'accent',
        },
        { text: ` ${rawHook}`, weight: 'medium' },
      ]
    : [{ text: cardMnemonic, color: 'gray' }]

  const cardIntervals = intervals
    ? en
      ? `Again ${intervals.again} · Hard ${intervals.hard} · Good ${intervals.good} · Easy ${intervals.easy}`
      : `忘了 ${intervals.again} · 模糊 ${intervals.hard} · 认识 ${intervals.good} · 太简单 ${intervals.easy}`
    : ''
  const cardIntervalsSpans = intervals
    ? en
      ? [
          { text: 'Again ', color: 'red', weight: 'semibold' },
          { text: intervals.again, color: 'red', mono: true },
          { text: ' · Hard ', color: 'amber', weight: 'semibold' },
          { text: intervals.hard, color: 'amber', mono: true },
          { text: ' · Good ', color: 'teal', weight: 'semibold' },
          { text: intervals.good, color: 'teal', mono: true },
          { text: ' · Easy ', color: 'green', weight: 'semibold' },
          { text: intervals.easy, color: 'green', mono: true },
        ]
      : [
          { text: '忘了 ', color: 'red', weight: 'semibold' },
          { text: intervals.again, color: 'red', mono: true },
          { text: ' · 模糊 ', color: 'amber', weight: 'semibold' },
          { text: intervals.hard, color: 'amber', mono: true },
          { text: ' · 认识 ', color: 'teal', weight: 'semibold' },
          { text: intervals.good, color: 'teal', mono: true },
          { text: ' · 太简单 ', color: 'green', weight: 'semibold' },
          { text: intervals.easy, color: 'green', mono: true },
        ]
    : []

  const cardProgress = en
    ? `Due ${queueInfo.dueCount} · Learned ${queueInfo.masteredCount} · Flag ${queueInfo.flaggedCount} · Total ${queueInfo.total}`
    : `待背 ${queueInfo.dueCount} · 已熟 ${queueInfo.masteredCount} · 红旗 ${queueInfo.flaggedCount} · 共 ${queueInfo.total}`

  const pageSummary = en
    ? `Page ${pageResult.page}/${pageResult.totalPages} · ${pageResult.totalFiltered} match(es) of ${pageResult.totalAll}`
    : `第 ${pageResult.page} / ${pageResult.totalPages} 页 · 筛选 ${pageResult.totalFiltered} / 共 ${pageResult.totalAll} 词`

  const ankiBanner = anki
    ? en
      ? `Suggested new limit: ${anki.recommended_new_limit}/day. ${anki.reason}`
      : anki.reason
    : en
      ? 'Works fully offline without Anki. Link AnkiDroid only if you want two-way sync.'
      : '不装 Anki 也能独立完整使用。仅在需要双向联动时连接 AnkiDroid。'

  const ankiSourceLine = ankiSource?.path
    ? en
      ? `Linked: ${ankiSource.label || ankiSource.path} · ${String(ankiSource.synced_at || '').slice(5, 16).replace('T', ' ')}`
      : `已直连：${ankiSource.label || ankiSource.path} · ${String(ankiSource.synced_at || '').slice(5, 16).replace('T', ' ')}`
    : ''

  const retentionText = progress.retentionPercent !== null ? `${progress.retentionPercent}%` : '—'
  const trendSum = progress.trend7d.reduce((a, b) => a + b, 0)
  const fsrsRetentionStr = settings.fsrs_retention.toFixed(2)
  const budgetStr = ['10', '15', '20', '30'].includes(String(Math.round(settings.daily_budget_minutes)))
    ? String(Math.round(settings.daily_budget_minutes))
    : '15'
  const pacingSummary = settings.adaptive_pacing
    ? en
      ? `Smart MPC: today ${progress.todayBaseLimit} new (cap ${settings.daily_new_limit}) · ${settings.daily_budget_minutes}m budget · ${Math.round(settings.fsrs_retention * 100)}% R*`
      : `智能控量已开：今日 ${progress.todayBaseLimit} 新词（上限 ${settings.daily_new_limit}）· 预算 ${settings.daily_budget_minutes} 分 · 保留率 ${Math.round(settings.fsrs_retention * 100)}%`
    : en
      ? `Fixed pacing: ${settings.daily_new_limit} new/day (today cap ${progress.effectiveNewLimit}) · ${Math.round(settings.fsrs_retention * 100)}% target retention`
      : `固定节奏：每日 ${settings.daily_new_limit} 新词（今日上限 ${progress.effectiveNewLimit}）· 目标保留率 ${Math.round(settings.fsrs_retention * 100)}%`

  const adaptiveStatusLine =
    settings.adaptive_pacing && plan
      ? en
        ? `Today: ${formatAdaptiveBadge(plan, 'en-US')} · α=${plan.damping_alpha} · 7d peak ${plan.peak_expected_reviews}`
        : `今日档位：${formatAdaptiveBadge(plan, 'zh-CN')} · 阻尼 α=${plan.damping_alpha} · 7日预期峰 ${plan.peak_expected_reviews} 张`
      : en
        ? 'Adaptive MPC is off; using your fixed daily new-word limit.'
        : '智能控量已关闭，按你选的固定新词数出卡。'

  const tomorrowPreviewLine = tomorrow
    ? en
      ? `Tomorrow est.: ${tomorrow.recommended_limit} new (${tomorrow.badge_en}) — ${tomorrow.reason_en}`
      : `明日预告：建议 ${tomorrow.recommended_limit} 新词（${tomorrow.badge_zh}）· ${tomorrow.reason}`
    : ''

  const flashcardPacingNote =
    hasCompactPacing
      ? en
        ? `${formatAdaptiveBadge(plan, 'en-US')}: today ${progress.todayBaseLimit} new (α=${plan.damping_alpha})`
        : `${formatAdaptiveBadge(plan, 'zh-CN')} · 今日新词调至 ${progress.todayBaseLimit}（阻尼 α=${plan.damping_alpha}）`
      : ''

  const doneSummary = en
    ? `Reviewed ${progress.todayReviewed} today (${progress.todayNewLearned} new) · ${queueInfo.totalNewCount} unseen left`
    : `今日已完成 ${progress.todayReviewed} 次复习（含新词 ${progress.todayNewLearned}）· 词库余 ${queueInfo.totalNewCount} 未学新词`

  return {
    totalWords: stats.vocabCount,
    flaggedCount: queueInfo.flaggedCount,
    dueCount: queueInfo.dueCount,
    masteredCount: queueInfo.masteredCount,
    todayProgressValue,
    todayProgressMax: totalTodayTarget,
    todayProgressLabel,
    todayProgressCaption,
    progressBandText,
    progressBandSpans,
    cardProgress,
    cardBadgeText,
    cardBadgeSpans,
    cardWord: current ? shortText(current.word, 60) : '',
    cardPhonetic: current?.phonetic ? `/${shortText(current.phonetic, 48)}/` : '',
    cardMeaning: current ? shortText(current.meaning || (en ? '(No meaning yet)' : '还没填释义，点「卡片工具」补一条'), 180) : '',
    cardMnemonic,
    cardMnemonicSpans,
    cardIntervals,
    cardIntervalsSpans,
    streakValue: en ? `${progress.streak}d` : `${progress.streak} 天`,
    streakCaption: en ? 'Daily streak' : '连续打卡',
    retentionValue: retentionText,
    retentionCaption: progress.totalReviewed30d > 0 ? (en ? `${progress.totalReviewed30d} reviews (30d)` : `近 30 天 ${progress.totalReviewed30d} 次`) : en ? 'No reviews yet' : '暂无记录',
    trend7d: progress.trend7d,
    trend7dValue: String(trendSum),
    trend7dCaption: en ? 'Reviews in last 7d' : '近 7 天累计复习',
    doneSummary,
    pacingSummary,
    adaptiveStatusLine: shortText(adaptiveStatusLine, 160),
    tomorrowPreviewLine: shortText(tomorrowPreviewLine, 180),
    flashcardPacingNote: shortText(flashcardPacingNote, 120),
    pageSummary,
    heroLeftLabel: anki ? (en ? 'New limit' : '明日新词上限') : en ? 'Due' : '待复习',
    heroLeftValue: anki ? String(anki.recommended_new_limit) : String(queueInfo.dueCount),
    heroRightLabel: en ? 'Total words' : '词本总数',
    heroRightValue: String(stats.vocabCount),
    heroRightCaption: en ? `${queueInfo.flaggedCount} flagged` : `红旗 ${queueInfo.flaggedCount} 词`,
    ankiBanner: shortText(ankiBanner, 180),
    ankiSourceLine: shortText(ankiSourceLine, 140),
    ankiHint: shortText(uiState.ankiHint || '', 180),
    wordItems: pageResult.items.map(formatWordItem),
    tipText: en
      ? 'Supports full JSON backup/restore, Anki .colpkg/.tsv, MoMo, Bubei, Eudic, Shanbay, and Baicizhan exports (up to 30,000 words).'
      : '支持完整 JSON 备份恢复、Anki（.colpkg/.apkg/.tsv）及墨墨、不背单词、欧路、扇贝、百词斩词表（上限 30,000 词）。',
    packForm: {
      pack: uiState.selectedPack || 'postgrad',
    },
    addWordForm: {
      word: '',
      meaning: '',
      mnemonic: '',
    },
    editHookForm: {
      mnemonic: current?.mnemonic || '',
    },
    fsrsForm: {
      adaptivePacing: Boolean(settings.adaptive_pacing),
      dailyBudgetMinutes: budgetStr,
      dailyNewLimit: ['10', '15', '20', '30', '50'].includes(String(settings.daily_new_limit))
        ? String(settings.daily_new_limit)
        : '20',
      fsrsRetention: ['0.85', '0.90', '0.95'].includes(fsrsRetentionStr) ? fsrsRetentionStr : '0.90',
    },
    searchForm: {
      query: searchQuery,
      filter: searchFilter,
    },
    ankiPathForm: {
      path: settings.anki_custom_path || '',
    },
  }
}

function legacyVocabView(en, canPick) {
  const actionItems = [{ label: en ? 'Connect Anki' : '连 AnkiDroid', icon: 'repeat', action: 'sync-anki' }]
  if (canPick) actionItems.push({ label: en ? 'Import list' : '导入词表', icon: 'download', action: 'pick-anki' })
  actionItems.push(
    { label: en ? 'Export TSV' : '导出 TSV', icon: 'save', action: 'export-tsv-file' },
    { label: en ? 'Copy TSV' : '复制 TSV', icon: 'copy', action: 'copy-tsv' },
  )
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: en ? 'Words' : '词本', value: { $: 'data.totalWords' } },
          { type: 'metric', label: en ? 'Due' : '待背', value: { $: 'data.dueCount' } },
        ],
      },
      { type: 'callout', tone: 'info', text: { $: 'data.ankiBanner' } },
      { type: 'actions', items: actionItems },
      { type: 'list', items: { $: 'data.wordItems' } },
    ],
  }
}

function buildHintCard(en, uiState) {
  if (!uiState?.ankiHint) return []
  return [
    {
      type: 'stack',
      style: { card: 'surface', padding: 'M', gap: 'S' },
      children: [
        {
          type: 'text',
          text: en ? 'Why auto-scan missed' : '没扫到，原因在这里',
          style: { size: 'body', weight: 'semibold' },
        },
        {
          type: 'text',
          text: { $: 'data.ankiHint' },
          tone: 'muted',
          style: { size: 'caption' },
        },
      ],
    },
  ]
}

function buildAnkiTabChildren(store, en, canPick, uiState) {
  const stats = store.getStats()
  const isLinked = stats.ankiImported || Boolean(stats.ankiSourcePath)
  const hintNode = buildHintCard(en, uiState)

  const localExportActions = [
    { label: en ? 'Backup all JSON' : '备份全部数据', icon: 'save', action: 'backup-data' },
    { label: en ? 'Export TSV' : '导出 TSV 文件', icon: 'download', action: 'export-tsv-file' },
  ]
  const copyTsvActions = [
    { label: en ? 'Copy TSV' : '复制 TSV', icon: 'copy', action: 'copy-tsv', style: 'plain' },
    { label: en ? 'Settings & Bug' : '设置与反馈', icon: 'settings', action: 'open-settings-panel', style: 'plain' },
  ]

  const ankiActions = [
    { label: en ? 'Sync AnkiDroid' : isLinked ? '同步 AnkiDroid' : '一键连 AnkiDroid', icon: 'refresh', action: 'sync-anki' },
  ]
  if (canPick) ankiActions.push({ label: en ? 'Import file' : '导入词表/备份', icon: 'download', action: 'pick-anki' })

  const ankiHeaderNodes = isLinked
    ? [
        {
          type: 'row',
          style: { columns: [1, 1], gap: 'M' },
          children: [
            {
              type: 'stack',
              style: { card: 'tinted', background: 'accent', padding: 'M' },
              children: [
                {
                  type: 'metric',
                  label: { $: 'data.heroLeftLabel' },
                  value: { $: 'data.heroLeftValue' },
                  style: { size: 'title', weight: 'semibold', color: 'accent' },
                },
              ],
            },
            {
              type: 'stack',
              style: { card: 'outlined', padding: 'M' },
              children: [
                {
                  type: 'metric',
                  label: { $: 'data.heroRightLabel' },
                  value: { $: 'data.heroRightValue' },
                  caption: { $: 'data.heroRightCaption' },
                  style: { size: 'title', weight: 'semibold' },
                },
              ],
            },
          ],
        },
        {
          type: 'stack',
          style: { card: 'surface', padding: 'M', gap: 'S' },
          children: [
            { type: 'text', text: { $: 'data.ankiBanner' }, style: { size: 'caption' } },
            ...(stats.ankiSourcePath
              ? [{ type: 'text', text: { $: 'data.ankiSourceLine' }, tone: 'muted', style: { size: 'caption' } }]
              : []),
          ],
        },
      ]
    : [
        {
          type: 'text',
          text: en
            ? 'Optional: sync with AnkiDroid or import TXT/CSV/TSV word lists from MoMo, Bubei, Eudic, Shanbay, or Baicizhan.'
            : '可选：不装 Anki 也能独立完整使用。需要迁移或联动时，可导入墨墨、不背、欧路、扇贝、百词斩词表或直连 AnkiDroid。',
          tone: 'muted',
          style: { size: 'caption' },
        },
      ]

  return [
    {
      type: 'stack',
      style: { card: 'surface', padding: 'M', gap: 'S' },
      children: [
        {
          type: 'text',
          text: en ? 'Offline FSRS pacing' : '纯本地 FSRS 节奏设置',
          style: { size: 'body', weight: 'semibold' },
        },
        {
          type: 'text',
          text: { $: 'data.pacingSummary' },
          tone: 'muted',
          style: { size: 'caption' },
        },
        {
          type: 'text',
          text: { $: 'data.adaptiveStatusLine' },
          tone: 'muted',
          style: { size: 'caption' },
        },
        {
          type: 'text',
          text: { $: 'data.tomorrowPreviewLine' },
          tone: 'muted',
          style: { size: 'caption' },
        },
        buildFsrsSettingsForm(en),
      ],
    },
    { type: 'actions', items: localExportActions },
    { type: 'actions', items: copyTsvActions },
    { type: 'divider', size: 'S' },
    {
      type: 'stack',
      style: { card: 'outlined', padding: 'M', gap: 'S' },
      children: [
        {
          type: 'text',
          text: en ? 'Link AnkiDroid / Import lists' : '联动 AnkiDroid / 导入其他背词软件',
          style: { size: 'body', weight: 'semibold' },
        },
        ...ankiHeaderNodes,
        { type: 'actions', items: ankiActions },
        ...hintNode,
      ],
    },
    {
      type: 'collapsible',
      label: en ? 'Custom Anki path' : '自定义 Anki 扫盘路径',
      expanded: false,
      children: [
        {
          type: 'form',
          submit: 'save-anki-path',
          submitLabel: en ? 'Save path' : '记住路径',
          children: [
            {
              type: 'textField',
              label: en ? 'Folder or file path' : '目录或备份文件路径',
              bind: 'data.ankiPathForm.path',
              placeholder: '/sdcard/Download/Anki',
              maxLength: 240,
            },
          ],
        },
      ],
    },
    { type: 'text', text: { $: 'data.tipText' }, tone: 'muted', style: { size: 'caption' } },
  ]
}

export function vocabPanelView(storeOrScope, scopeOrCaps, maybeCaps, uiState = {}) {
  const hasStore = storeOrScope && typeof storeOrScope.getStats === 'function'
  const store = hasStore ? storeOrScope : null
  const caps = hasStore ? maybeCaps : scopeOrCaps
  const en = isEn(caps?.locale)
  const canPick = Boolean(caps?.features?.includes?.('files'))

  if (!supportsV2Layout(caps)) return legacyVocabView(en, canPick)

  if (store && isVocabEmpty(store)) {
    const ankiActions = [{ label: en ? 'Connect AnkiDroid' : '一键连 AnkiDroid', icon: 'repeat', action: 'sync-anki' }]
    if (canPick) ankiActions.push({ label: en ? 'Import list' : '导入词表/备份', icon: 'download', action: 'pick-anki' })
    const hintNode = buildHintCard(en, uiState)

    return {
      v: 2,
      accent: 'app',
      type: 'stack',
      style: { gap: 'M', padding: 'S' },
      children: [
        {
          type: 'stack',
          style: { card: 'tinted', background: 'accent', padding: 'M', gap: 'S' },
          children: [
            {
              type: 'text',
              text: en ? 'Pick a full wordbook' : '选一本词书，直接开背',
              style: { size: 'subtitle', weight: 'semibold' },
            },
            {
              type: 'text',
              text: en
                ? 'Full open-source wordbooks (ECDICT MIT, 11,476 words) — every word ships with a refined memory hook and FSRS v4.5 scheduling.'
                : '接入开源全量词库（ECDICT MIT，1.1 万词），每词自带精修记忆钩子，内置 FSRS 防雪崩控量。整本直接开背，无需分批领取。',
              tone: 'muted',
              style: { size: 'caption' },
            },
          ],
        },
        buildPackForm(en, caps?.locale, en ? 'Start this book' : '开始背这本'),
        {
          type: 'collapsible',
          label: en ? 'Add your own term' : '自己加词条',
          expanded: false,
          children: [buildAddWordForm(en)],
        },
        {
          type: 'collapsible',
          label: en ? 'Import from Anki / MoMo / Eudic' : '已有 Anki 或其他背词软件？',
          expanded: Boolean(uiState?.ankiHint),
          children: [
            { type: 'text', text: { $: 'data.tipText' }, tone: 'muted', style: { size: 'caption' } },
            { type: 'actions', items: ankiActions },
            ...hintNode,
          ],
        },
      ],
    }
  }

  const revealed = Boolean(uiState?.revealed)
  const stats = store ? store.getStats() : { flaggedWords: 0 }
  const queueInfo = store ? store.getFlashcardQueue({ preferredWord: uiState?.currentWord || '', locale: caps?.locale }) : null
  const todayDone = Boolean(queueInfo?.todayDone)
  const hasUndo = Boolean(queueInfo?.progress?.hasUndo)
  const hasUnseen = (queueInfo?.totalNewCount || 0) > 0
  const isStyleSample = Boolean(queueInfo?.current?.style_sample)
  const hasPhonetic = Boolean(queueInfo?.current?.phonetic)
  const intervals = queueInfo?.intervals || null
  const fmtInt = (val) => (val ? String(val).replace(/分钟/g, '分') : '')

  const progressBandNode = {
    type: 'stack',
    style: { card: 'surface', padding: 'S' },
    children: [
      {
        type: 'text',
        text: { $: 'data.progressBandText' },
        spans: { $: 'data.progressBandSpans' },
        style: { size: 'caption', align: 'center' },
      },
    ],
  }

  const hasTomorrowPreview = Boolean(queueInfo?.progress?.tomorrowPreview)
  let cardTabChildren
  if (todayDone) {
    const doneActions = []
    if (hasUnseen) {
      doneActions.push({ label: en ? 'Practice +10 new' : '加练 10 个新词', icon: 'add', action: 'boost-new-quota' })
    }
    if (hasUndo) {
      doneActions.push({ label: en ? 'Undo last' : '撤销上一张', icon: 'history', action: 'undo-review' })
    }
    doneActions.push({ label: en ? 'Story quiz' : '难词编段子', icon: 'chat', action: 'story-quiz' })

    cardTabChildren = [
      progressBandNode,
      {
        type: 'stack',
        style: { card: 'tinted', background: 'accent', padding: 'L', gap: 'M' },
        children: [
          {
            type: 'text',
            text: en ? 'All caught up today!' : '今日背词打卡完成！',
            style: { size: 'title', weight: 'bold', align: 'center' },
          },
          {
            type: 'text',
            text: { $: 'data.doneSummary' },
            tone: 'muted',
            style: { size: 'caption', align: 'center' },
          },
          {
            type: 'row',
            style: { columns: [1, 2], gap: 'M', align: 'center' },
            children: [
              {
                type: 'progress',
                shape: 'ring',
                value: 100,
                max: 100,
                tone: 'good',
                label: en ? 'Today' : '今日完成',
              },
              {
                type: 'metric',
                label: en ? 'Last 7 days' : '近 7 天背词',
                value: { $: 'data.trend7dValue' },
                caption: { $: 'data.trend7dCaption' },
                tone: 'good',
                trend: { $: 'data.trend7d' },
              },
            ],
          },
          {
            type: 'row',
            style: { columns: [1, 1], gap: 'M' },
            children: [
              {
                type: 'metric',
                label: { $: 'data.streakCaption' },
                value: { $: 'data.streakValue' },
                tone: 'good',
              },
              {
                type: 'metric',
                label: en ? '30d retention' : '近期保留率',
                value: { $: 'data.retentionValue' },
                caption: { $: 'data.retentionCaption' },
                tone: 'info',
              },
            ],
          },
        ],
      },
      { type: 'actions', items: doneActions.slice(0, 4) },
      ...(hasTomorrowPreview
        ? [
            {
              type: 'stack',
              style: { card: 'surface', padding: 'M', gap: 'S' },
              children: [
                {
                  type: 'text',
                  text: { $: 'data.tomorrowPreviewLine' },
                  tone: 'muted',
                  style: { size: 'caption', align: 'center' },
                },
              ],
            },
          ]
        : []),
    ]
  } else {
    const flashcardChildren = [
      {
        type: 'text',
        text: { $: 'data.cardBadgeText' },
        spans: { $: 'data.cardBadgeSpans' },
        style: { size: 'caption', align: 'center' },
      },
      {
        type: 'text',
        text: { $: 'data.cardWord' },
        style: { size: 'display', weight: 'bold', align: 'center', maxLines: 2 },
      },
      ...(hasPhonetic
        ? [
            {
              type: 'text',
              text: { $: 'data.cardPhonetic' },
              tone: 'muted',
              style: { size: 'caption', align: 'center', maxLines: 1 },
            },
          ]
        : []),
    ]

    if (revealed) {
      flashcardChildren.push(
        { type: 'divider', size: 'S' },
        {
          type: 'text',
          text: { $: 'data.cardMeaning' },
          style: { size: 'subtitle', weight: 'semibold', align: 'center', maxLines: 4 },
        },
        {
          type: 'stack',
          style: { card: 'surface', padding: 'S', gap: 'S' },
          children: [
            {
              type: 'text',
              text: { $: 'data.cardMnemonic' },
              spans: { $: 'data.cardMnemonicSpans' },
              style: { size: 'body', align: 'start', maxLines: 5 },
            },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: en ? 'Swap hook' : '换个助记', icon: 'refresh', action: 'card-flag-rewrite', style: 'plain' },
            { label: en ? 'Ask chat AI' : '让AI帮记', icon: 'chat', action: 'ask-ai-mnemonic', style: 'plain' },
          ],
        },
      )
    } else {
      flashcardChildren.push(
        { type: 'spacer', size: 'S' },
        {
          type: 'text',
          text: en ? 'Recall the meaning, then flip.' : '先想一想意思，再点下面翻面。',
          tone: 'muted',
          style: { size: 'caption', align: 'center' },
        },
      )
    }

    const fmtRateLabel = (base, val) => {
      const iv = fmtInt(val)
      return iv ? `${base} ${iv}` : base
    }
    const ratingRows = revealed
      ? [
          {
            type: 'actions',
            items: [
              {
                label: fmtRateLabel(en ? 'Again' : '忘了', intervals?.again),
                icon: 'replay',
                action: 'card-again',
                style: 'plain',
              },
              {
                label: fmtRateLabel(en ? 'Hard' : '模糊', intervals?.hard),
                icon: 'clock',
                action: 'card-hard',
                style: 'plain',
              },
            ],
          },
          {
            type: 'actions',
            items: [
              {
                label: fmtRateLabel(en ? 'Good' : '认识', intervals?.good),
                icon: 'check',
                action: 'card-good',
              },
              {
                label: fmtRateLabel(en ? 'Easy' : '简单', intervals?.easy),
                icon: 'bolt',
                action: 'card-easy',
                style: 'plain',
              },
            ],
          },
        ]
      : [
          {
            type: 'actions',
            items: [{ label: en ? 'Show meaning' : '看释义', icon: 'read', action: 'reveal-card' }],
          },
        ]

    const secondaryActionRow = [
      {
        label: isStyleSample ? (en ? 'Style saved' : '已设风格样本') : en ? 'Save as style' : '设为风格参考',
        icon: 'star',
        action: 'toggle-style-sample',
        style: 'plain',
      },
      hasUndo
        ? { label: en ? 'Undo last' : '撤销上一张', icon: 'history', action: 'undo-review', style: 'plain' }
        : { label: en ? 'Reset progress' : '重置本词进度', icon: 'refresh', action: 'reset-word-progress', style: 'plain' },
    ]
    const confirmingDeleteWord = Boolean(
      uiState?.pendingDeleteWord &&
      queueInfo?.current?.word &&
      uiState.pendingDeleteWord.toLowerCase() === queueInfo.current.word.toLowerCase(),
    )
    const dangerActionRow = confirmingDeleteWord
      ? [
          { label: en ? 'Yes, delete' : '是，确认删除', icon: 'delete', action: 'confirm-delete-word' },
          { label: en ? 'No, keep' : '否，保留', icon: 'check', action: 'cancel-delete-word', style: 'plain' },
        ]
      : hasUndo
        ? [
            { label: en ? 'Reset progress' : '重置本词进度', icon: 'refresh', action: 'reset-word-progress', style: 'plain' },
            { label: en ? 'Del word' : '删', icon: 'delete', action: 'request-delete-word', style: 'plain' },
          ]
        : [{ label: en ? 'Del word' : '删', icon: 'delete', action: 'request-delete-word', style: 'plain' }]

    cardTabChildren = [
      progressBandNode,
      {
        type: 'stack',
        style: { card: 'tinted', background: 'accent', padding: 'M', gap: 'S' },
        children: flashcardChildren,
      },
      ...ratingRows,
      {
        type: 'collapsible',
        label: en ? 'Card tools (edit / undo / more)' : '卡片工具（编辑 / 撤销 / 更多）',
        expanded: confirmingDeleteWord,
        children: [
          { type: 'actions', items: secondaryActionRow },
          buildEditHookForm(en),
          ...(confirmingDeleteWord
            ? [
                {
                  type: 'text',
                  text: en ? `Delete "${queueInfo.current.word}" from deck?` : `确定从词本删除「${queueInfo.current.word}」吗？`,
                  tone: 'warn',
                  style: { size: 'caption', weight: 'semibold' },
                },
              ]
            : []),
          { type: 'actions', items: dangerActionRow },
        ],
      },
    ]
  }

  const libraryActions = []
  if (stats.flaggedWords > 0) {
    libraryActions.push({ label: en ? 'Rewrite flags' : '重写红旗助记', icon: 'sparkle', action: 'rewrite-flags' })
    libraryActions.push({ label: en ? 'Clear flags' : '清空红旗', icon: 'clear', action: 'clear-all-flags', style: 'plain' })
  }
  libraryActions.push({ label: en ? 'Story quiz' : '难词编段子', icon: 'chat', action: 'story-quiz' })

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    style: { gap: 'M' },
    children: [
      {
        type: 'tabs',
        items: [
          {
            label: en ? 'Cards' : '闪卡',
            children: cardTabChildren,
          },
          {
            label: en ? 'Deck' : '词库与搜索',
            children: [
              buildSearchForm(en),
              { type: 'text', text: { $: 'data.pageSummary' }, tone: 'muted', style: { size: 'caption' } },
              { type: 'list', items: { $: 'data.wordItems' } },
              {
                type: 'actions',
                items: [
                  { label: en ? 'Prev page' : '上一页', icon: 'collapse', action: 'vocab-prev-page' },
                  { label: en ? 'Next page' : '下一页', icon: 'expand', action: 'vocab-next-page' },
                ],
              },
              {
                type: 'collapsible',
                label: en ? 'Add a word' : '手动加词条',
                expanded: false,
                children: [buildAddWordForm(en)],
              },
              {
                type: 'collapsible',
                label: en ? 'Add another wordbook' : '添加其他词书',
                expanded: false,
                children: [buildPackForm(en, caps?.locale, en ? 'Add full book' : '整本加入词本')],
              },
              {
                type: 'collapsible',
                label: en ? 'Batch tools' : '批量操作',
                expanded: false,
                children: [{ type: 'actions', items: libraryActions }],
              },
            ],
          },
          {
            label: en ? 'Data & Sync' : '数据与同步',
            children: buildAnkiTabChildren(store || { getStats: () => ({ ankiImported: false, ankiSourcePath: null }) }, en, canPick, uiState),
          },
        ],
      },
    ],
  }
}
