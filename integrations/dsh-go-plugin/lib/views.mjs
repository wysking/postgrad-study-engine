/**
 * Native DSH Go v2 views (`accent: "app"` so colors follow the user's App theme).
 *
 * - Vocab panel opens straight into word-pack selection when empty (never gated
 *   behind Anki import), and straight into a zero-token flashcard once populated.
 * - Memory panel provides an inline native mistake form + one-tap resolve so
 *   only "出同类题" starts a chat prompt.
 * - No `style: "primary"` on v2 buttons, no password inputs, automatic v1 fallback.
 */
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
    set.has('chips')
  )
}

export function isMemoryEmpty(store) {
  const s = store.getStats()
  return s.records === 0 && s.activeMistakes === 0 && s.resolvedMistakes === 0 && !s.hasContext
}

export function isVocabEmpty(store) {
  const s = store.getStats()
  return s.vocabCount === 0
}

// ── Composer strip (<= 24 chars) ────────────────────────────────────────────

export function buildStripData(stats, locale) {
  const en = isEn(locale)
  if (stats.records === 0 && stats.activeMistakes === 0 && stats.vocabCount === 0) {
    return { text: en ? 'Study Buddy' : '学习搭子 · 点开记词记错' }
  }
  if (en) {
    return { text: shortText(`W:${stats.vocabCount} E:${stats.activeMistakes} N:${stats.records}`, 24) }
  }
  const full = `词${stats.vocabCount} · 错因${stats.activeMistakes} · 记${stats.records}`
  if (full.length <= 24) return { text: full }
  return { text: shortText(`词${stats.vocabCount}·错${stats.activeMistakes}·记${stats.records}`, 24) }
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

function buildPackForm(en, locale, submitLabel) {
  return {
    type: 'form',
    submit: 'load-pack',
    submitLabel,
    children: [
      {
        type: 'chips',
        label: en ? 'Built-in word packs' : '选一套高频词包',
        bind: 'data.packForm.pack',
        options: wordPackOptions(locale),
        required: true,
      },
    ],
  }
}

// ── Native panel 1: Study Memory & Errors ───────────────────────────────────

export function memoryPanelData(store, locale) {
  const en = isEn(locale)
  const stats = store.getStats()
  const rawContext = store.getLearnerContext()
  const contextText = rawContext
    ? shortText(rawContext.replace(/#{1,3}\s*/g, '').replace(/\n+/g, ' · '), 420)
    : en
      ? 'Not summarized yet. Chat a few rounds and tap Refresh whenever you like.'
      : '还没生成画像。聊几轮或记完错因后点「整理最新记忆」，新对话就会自动记住你。'

  const mistakes = store.listMistakes({ status: 'active', limit: 10 })
  const mistakeItems = mistakes.map((m) => ({
    title: shortText(m.title, 34),
    subtitle: shortText([m.subject, m.detail].filter(Boolean).join(' · ') || (en ? 'Tap to practice' : '点一下出同类题'), 54),
    trailing: en ? `${m.count}x` : `${m.count}次`,
    icon: 'bug',
    tone: m.count >= 3 ? 'warn' : undefined,
    action: { id: 'practice-mistake', args: { id: m.id, title: shortText(m.title, 34) } },
  }))

  const records = store.listRecords({ limit: 8 })
  const recordItems = records.map((r) => ({
    title: shortText(r.topic || r.subject_label || (en ? 'Study note' : '学习记录'), 28),
    subtitle: shortText(r.summary, 64),
    trailing: String(r.occurred_on || r.received_at || '').slice(5, 10),
    icon: 'note',
  }))

  const heroFallback = en
    ? `${stats.activeMistakes} errors · ${stats.records} notes · ${stats.vocabCount} words`
    : `待改错因 ${stats.activeMistakes} · 记录 ${stats.records} · 词本 ${stats.vocabCount}`
  const heroSpans = en
    ? [
        { text: String(stats.activeMistakes), color: stats.activeMistakes > 0 ? 'amber' : 'gray', weight: 'semibold', mono: true },
        { text: ' errors · ', color: 'gray' },
        { text: String(stats.records), color: 'accent', weight: 'semibold', mono: true },
        { text: ' notes · ', color: 'gray' },
        { text: String(stats.vocabCount), color: 'accent', weight: 'semibold', mono: true },
        { text: ' words', color: 'gray' },
      ]
    : [
        { text: '待改错因 ', color: 'gray' },
        { text: String(stats.activeMistakes), color: stats.activeMistakes > 0 ? 'amber' : 'gray', weight: 'semibold', mono: true },
        { text: ' · 记录 ', color: 'gray' },
        { text: String(stats.records), color: 'accent', weight: 'semibold', mono: true },
        { text: ' · 词本 ', color: 'gray' },
        { text: String(stats.vocabCount), color: 'accent', weight: 'semibold', mono: true },
      ]

  return {
    records: stats.records,
    activeMistakes: stats.activeMistakes,
    vocabCount: stats.vocabCount,
    heroFallback,
    heroSpans,
    contextText,
    pendingText:
      stats.pendingReview > 0
        ? en
          ? `${stats.pendingReview} new note(s) waiting to refresh`
          : `有 ${stats.pendingReview} 条新记录，空闲时会自动整理`
        : en
          ? 'Profile is up to date'
          : '画像已是最新',
    mistakeItems,
    recordItems,
    mistakeForm: {
      title: '',
      subject: '',
      detail: '',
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

export function memoryPanelView(storeOrScope, scopeOrCaps, maybeCaps) {
  const hasStore = storeOrScope && typeof storeOrScope.getStats === 'function'
  const store = hasStore ? storeOrScope : null
  const caps = hasStore ? maybeCaps : scopeOrCaps
  const en = isEn(caps?.locale)

  if (!supportsV2Layout(caps)) return legacyMemoryView(en)

  if (store && isMemoryEmpty(store)) {
    return {
      v: 2,
      accent: 'app',
      type: 'stack',
      style: { gap: 'M', padding: 'S' },
      children: [
        {
          type: 'emptyState',
          icon: 'book',
          title: en ? 'Auto-saved after practice' : '做完题会自动归档',
          message: en
            ? 'Just practice in chat. Each finished turn saves mistakes and progress automatically — no forms to fill.'
            : '正常在聊天里刷题、问错题就行，每轮聊完自动提炼错因和进度，不用自己填表。',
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
        {
          type: 'text',
          text: en ? 'All notes stay local on your phone.' : '记录都存在手机本地，不联网。',
          tone: 'muted',
          style: { size: 'caption', align: 'center' },
        },
      ],
    }
  }

  const activeMistakes = store ? store.listMistakes({ status: 'active', limit: 6 }) : []
  const mistakeCards = activeMistakes.length
    ? activeMistakes.map((m) => {
        const cardChildren = [
          {
            type: 'text',
            text: shortText(m.title, 44),
            style: { size: 'body', weight: 'semibold', maxLines: 2 },
          },
          {
            type: 'text',
            text: shortText(
              [m.subject, en ? `${m.count}x` : `已犯 ${m.count} 次`].filter(Boolean).join(' · '),
              60,
            ),
            tone: 'muted',
            style: { size: 'caption' },
          },
        ]
        if (m.detail) {
          cardChildren.push({
            type: 'text',
            text: shortText(m.detail, 120),
            style: { size: 'caption', maxLines: 3 },
          })
        }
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
          ],
        })
        return {
          type: 'stack',
          style: { card: 'surface', padding: 'M', gap: 'S' },
          children: cardChildren,
        }
      })
    : [
        {
          type: 'text',
          text: en ? 'No open mistakes right now. Nice work!' : '目前没有待改错因，继续保持。',
          tone: 'muted',
          style: { size: 'caption' },
        },
      ]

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
            children: [
              {
                type: 'collapsible',
                label: en ? 'Add a mistake' : '随手记一条错因',
                expanded: false,
                children: [buildMistakeForm(en)],
              },
              ...mistakeCards,
            ],
          },
          {
            label: en ? 'Profile' : 'AI 眼里的你',
            children: [
              {
                type: 'stack',
                style: { card: 'surface', padding: 'M', gap: 'S' },
                children: [
                  { type: 'text', text: { $: 'data.contextText' }, style: { size: 'body' } },
                  { type: 'text', text: { $: 'data.pendingText' }, tone: 'muted', style: { size: 'caption' } },
                ],
              },
              {
                type: 'actions',
                items: [
                  { label: en ? 'Refresh' : '整理最新记忆', icon: 'sparkle', action: 'consolidate' },
                  { label: en ? 'Copy' : '复制摘要', icon: 'copy', action: 'copy-summary' },
                ],
              },
            ],
          },
          {
            label: en ? 'Notes' : '最近记录',
            children: [
              { type: 'list', items: { $: 'data.recordItems' } },
              {
                type: 'collapsible',
                label: en ? 'Manage notes' : '管理记录',
                expanded: false,
                children: [
                  {
                    type: 'actions',
                    items: [{ label: en ? 'Undo latest' : '撤回最新一条', icon: 'delete', action: 'delete-latest' }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  }
}

// ── Native panel 2: Vocab Flashcards & AnkiDroid ────────────────────────────

export function vocabPanelData(store, locale, uiState = {}) {
  const en = isEn(locale)
  const { words, total, anki_summary: anki, anki_source: ankiSource } = store.listVocab({ limit: 40 })
  const queueInfo = store.getFlashcardQueue({ preferredWord: uiState.currentWord || '' })
  const current = queueInfo.current
  const revealed = Boolean(uiState.revealed)

  const formatWordItem = (w) => ({
    title: shortText(w.word, 30),
    subtitle: shortText(
      [w.meaning, w.mnemonic ? (en ? `Hook: ${w.mnemonic}` : `助记：${w.mnemonic}`) : ''].filter(Boolean).join(' ｜ ') ||
        (en ? 'Tap to review' : '点一下切到闪卡'),
      60,
    ),
    trailing: w.flagged ? (en ? 'Flag' : '红旗') : w.lapses > 0 ? (en ? `${w.lapses}x` : `忘${w.lapses}次`) : w.mastery > 0 ? (en ? 'OK' : '已熟') : '',
    icon: w.flagged ? 'flag' : 'book',
    tone: w.flagged ? 'warn' : undefined,
    action: { id: 'focus-word', args: { word: w.word } },
  })

  const cardProgress = en
    ? `Due ${queueInfo.dueCount} · Familiar ${queueInfo.masteredCount} · Flag ${queueInfo.flaggedCount}`
    : `待背 ${queueInfo.dueCount} · 已熟 ${queueInfo.masteredCount} · 红旗 ${queueInfo.flaggedCount}`

  const ankiBanner = anki
    ? en
      ? `Suggested new limit: ${anki.recommended_new_limit}/day. ${anki.reason}`
      : anki.reason
    : en
      ? 'Sync once to get tomorrow’s suggested new-card limit and stubborn words.'
      : '连上 AnkiDroid 后自动算出明日新词上限和总忘词。'

  const ankiSourceLine = ankiSource?.path
    ? en
      ? `Linked: ${ankiSource.label || ankiSource.path} · Synced ${String(ankiSource.synced_at || '').slice(5, 16).replace('T', ' ')}`
      : `已直连：${ankiSource.label || ankiSource.path} · ${String(ankiSource.synced_at || '').slice(5, 16).replace('T', ' ')}`
    : ''

  return {
    totalWords: total,
    flaggedCount: queueInfo.flaggedCount,
    dueCount: queueInfo.dueCount,
    masteredCount: queueInfo.masteredCount,
    cardProgress,
    cardWord: current ? shortText(current.word, 60) : '',
    cardMeaning: current ? shortText(current.meaning || (en ? '(No meaning yet)' : '还没填释义，点下面可改助记'), 180) : '',
    cardMnemonic:
      current && current.mnemonic
        ? en
          ? `Hook: ${shortText(current.mnemonic, 160)}`
          : `助记：${shortText(current.mnemonic, 160)}`
        : en
          ? 'Tap Flag below if you want a sharper memory hook.'
          : '记不住就点「🚩 换助记」，帮你换个更好记的角度。',
    cardStatus: current && revealed ? (current.flagged ? (en ? 'Flagged' : '已标红旗') : current.lapses > 0 ? (en ? `Forgot ${current.lapses}x` : `忘过 ${current.lapses} 次`) : '') : '',
    heroLeftLabel: anki ? (en ? 'New limit' : '明日新词上限') : en ? 'Due' : '待复习',
    heroLeftValue: anki ? String(anki.recommended_new_limit) : String(queueInfo.dueCount),
    heroRightLabel: en ? 'Total words' : '词本总数',
    heroRightValue: String(total),
    heroRightCaption: en ? `${queueInfo.flaggedCount} flagged` : `红旗 ${queueInfo.flaggedCount} 词`,
    ankiBanner: shortText(ankiBanner, 180),
    ankiSourceLine: shortText(ankiSourceLine, 140),
    ankiHint: shortText(uiState.ankiHint || '', 180),
    wordItems: words.map(formatWordItem),
    tipText: en
      ? 'Copy TSV and import in AnkiDroid with "update existing notes" to keep review history.'
      : '点「复制 TSV 导回」保存为 .tsv，在 AnkiDroid 选「按首列更新现有笔记」导入，不丢复习进度。',
    packForm: {
      pack: uiState.selectedPack || 'cet',
    },
    addWordForm: {
      word: '',
      meaning: '',
      mnemonic: '',
    },
  }
}

function legacyVocabView(en, canPick) {
  const actionItems = [{ label: en ? 'Connect Anki' : '连 AnkiDroid', icon: 'repeat', action: 'sync-anki' }]
  if (canPick) actionItems.push({ label: en ? 'Pick file' : '选文件导入', icon: 'download', action: 'pick-anki' })
  actionItems.push(
    { label: en ? 'Rewrite flags' : '重写红旗助记', icon: 'sparkle', action: 'rewrite-flags' },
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

function buildAnkiTabChildren(store, en, canPick, uiState) {
  const stats = store.getStats()
  const isLinked = stats.ankiImported || Boolean(stats.ankiSourcePath)
  const hintNode = uiState?.ankiHint
    ? [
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
    : []

  if (isLinked) {
    const actions = [{ label: en ? 'Sync AnkiDroid' : '同步 AnkiDroid', icon: 'refresh', action: 'sync-anki' }]
    if (canPick) actions.push({ label: en ? 'Pick file' : '手动选文件', icon: 'download', action: 'pick-anki' })
    actions.push({ label: en ? 'Copy TSV' : '复制 TSV 导回', icon: 'copy', action: 'copy-tsv' })
    return [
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
      { type: 'actions', items: actions },
      ...hintNode,
      { type: 'text', text: { $: 'data.tipText' }, tone: 'muted', style: { size: 'caption' } },
    ]
  }

  const actions = [{ label: en ? 'Connect AnkiDroid' : '一键连 AnkiDroid', icon: 'repeat', action: 'sync-anki' }]
  actions.push({ label: en ? 'Copy TSV' : '复制词本 TSV', icon: 'copy', action: 'copy-tsv' })
  if (canPick) actions.push({ label: en ? 'Pick file' : '手动选文件', icon: 'download', action: 'pick-anki' })

  return [
    {
      type: 'stack',
      style: { card: 'surface', padding: 'M', gap: 'S' },
      children: [
        {
          type: 'text',
          text: en ? 'Offline commute or multi-device sync?' : '想地铁离线刷、或者跨设备同步？',
          style: { size: 'body', weight: 'semibold' },
        },
        {
          type: 'text',
          text: en
            ? 'Install the free open-source AnkiDroid app, copy this deck over as TSV, and link it back anytime for one-tap sync.'
            : '装个免费开源的 AnkiDroid，点下面把词本导过去就能离线刷；后面点「一键连 AnkiDroid」，自动互相同步复习记录和红旗词。',
          tone: 'muted',
          style: { size: 'caption' },
        },
      ],
    },
    { type: 'actions', items: actions },
    ...hintNode,
    {
      type: 'text',
      text: en ? 'Reads a temp snapshot only; never touches your original deck.' : '只读临时副本，不会改坏原牌库；数据全在手机本地。',
      tone: 'muted',
      style: { size: 'caption' },
    },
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
    if (canPick) ankiActions.push({ label: en ? 'Pick file' : '手动选文件', icon: 'download', action: 'pick-anki' })
    const hintNode = uiState?.ankiHint
      ? [{ type: 'text', text: { $: 'data.ankiHint' }, tone: 'muted', style: { size: 'caption' } }]
      : []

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
              text: en ? 'Pick a pack and start' : '选个词包，立刻开背',
              style: { size: 'subtitle', weight: 'semibold' },
            },
            {
              type: 'text',
              text: en
                ? 'Imports locally in a second with zero tokens. Or add your own terms below.'
                : '本地秒导入，不耗额度；也能在下面自己加任意学科词条。',
              tone: 'muted',
              style: { size: 'caption' },
            },
          ],
        },
        buildPackForm(en, caps?.locale, en ? 'Import & start' : '导入并开背'),
        {
          type: 'collapsible',
          label: en ? 'Add your own term' : '自己加词条',
          expanded: false,
          children: [buildAddWordForm(en)],
        },
        {
          type: 'collapsible',
          label: en ? 'Already use AnkiDroid?' : '已有 AnkiDroid？一键直连',
          expanded: Boolean(uiState?.ankiHint),
          children: [
            {
              type: 'text',
              text: en
                ? 'Auto-scans your AnkiDroid folder or latest backup read-only.'
                : '自动扫描手机里的 AnkiDroid 库或最新备份，只读同步。',
              tone: 'muted',
              style: { size: 'caption' },
            },
            { type: 'actions', items: ankiActions },
            ...hintNode,
          ],
        },
      ],
    }
  }

  const revealed = Boolean(uiState?.revealed)
  const stats = store ? store.getStats() : { flaggedWords: 0 }

  const flashcardChildren = [
    {
      type: 'text',
      text: { $: 'data.cardProgress' },
      tone: 'muted',
      style: { size: 'caption', align: 'center' },
    },
    { type: 'spacer', size: 'S' },
    {
      type: 'text',
      text: { $: 'data.cardWord' },
      style: { size: 'display', weight: 'bold', align: 'center', maxLines: 2 },
    },
  ]

  if (revealed) {
    flashcardChildren.push(
      { type: 'divider', size: 'S' },
      {
        type: 'text',
        text: { $: 'data.cardMeaning' },
        style: { size: 'subtitle', weight: 'medium', align: 'center', maxLines: 4 },
      },
      {
        type: 'text',
        text: { $: 'data.cardMnemonic' },
        tone: 'muted',
        style: { size: 'body', align: 'center', maxLines: 4 },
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

  const cardActions = revealed
    ? [
        { label: en ? 'Got it' : '认识', icon: 'check', action: 'card-know' },
        { label: en ? 'Forgot' : '忘了', icon: 'replay', action: 'card-forgot' },
        { label: en ? '🚩 New hook' : '🚩 换助记', icon: 'flag', action: 'card-flag-rewrite' },
      ]
    : [{ label: en ? 'Show meaning' : '看释义', icon: 'read', action: 'reveal-card' }]

  const libraryActions = []
  if (stats.flaggedWords > 0) {
    libraryActions.push({ label: en ? 'Rewrite flags' : '重写红旗助记', icon: 'sparkle', action: 'rewrite-flags' })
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
            children: [
              {
                type: 'stack',
                style: { card: 'tinted', background: 'accent', padding: 'L', gap: 'M' },
                children: flashcardChildren,
              },
              { type: 'actions', items: cardActions },
            ],
          },
          {
            label: en ? 'Deck' : '词库与加词',
            children: [
              {
                type: 'collapsible',
                label: en ? 'Add a word' : '手动加词条',
                expanded: false,
                children: [buildAddWordForm(en)],
              },
              {
                type: 'collapsible',
                label: en ? 'Import word pack' : '导入内置词包',
                expanded: false,
                children: [buildPackForm(en, caps?.locale, en ? 'Import pack' : '导入词包')],
              },
              { type: 'actions', items: libraryActions },
              { type: 'list', items: { $: 'data.wordItems' } },
            ],
          },
          {
            label: en ? 'Anki' : 'Anki 同步',
            children: buildAnkiTabChildren(store || { getStats: () => ({ ankiImported: false, ankiSourcePath: null }) }, en, canPick, uiState),
          },
        ],
      },
    ],
  }
}
