/**
 * Plain-language native views for DSH Go (v2 with `accent: "app"` so colors
 * automatically match the user's chosen App theme in both light & dark mode).
 *
 * Design principles:
 * - First-time empty screens show a single calm `emptyState` with one gentle CTA
 *   instead of dumping 0/0/0 counters, empty lists, or rows of buttons.
 * - Populated screens use `tabs` + collapsed `collapsible` sections for progressive
 *   disclosure so mobile screens stay airy and uncluttered.
 * - No `style: "primary"` on v2 buttons (v2 uses outlined buttons uniformly).
 * - Automatic v1 fallback when an older App advertises `caps.components` without v2.
 */
const isEn = (locale) => typeof locale === 'string' && locale.toLowerCase().startsWith('en')

function shortText(text, maxChars) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxChars) return s
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`
}

function supportsV2Layout(caps) {
  if (!Array.isArray(caps?.components)) return true
  const set = new Set(caps.components)
  return set.has('tabs') && set.has('collapsible') && set.has('emptyState')
}

export function isMemoryEmpty(store) {
  const s = store.getStats()
  return s.records === 0 && s.activeMistakes === 0 && s.vocabCount === 0 && !s.hasContext
}

export function isVocabEmpty(store) {
  const s = store.getStats()
  return s.vocabCount === 0 && !s.ankiImported
}

// ── Composer strip (<= 24 chars) ────────────────────────────────────────────

export function buildStripData(stats, locale) {
  const en = isEn(locale)
  if (stats.records === 0 && stats.activeMistakes === 0 && stats.vocabCount === 0) {
    return { text: en ? 'Study Buddy' : '学习搭子 · 点开看看' }
  }
  if (en) {
    return { text: shortText(`M:${stats.records} E:${stats.activeMistakes} W:${stats.vocabCount}`, 24) }
  }
  const full = `记住${stats.records} · 错因${stats.activeMistakes} · 词${stats.vocabCount}`
  if (full.length <= 24) return { text: full }
  return { text: shortText(`记${stats.records}·错${stats.activeMistakes}·词${stats.vocabCount}`, 24) }
}

// ── Tool cards (v2, accent: "app", read-only, <= 8 KiB, no buttons/bindings) ─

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
        { type: 'text', text: shortText(value?.message || '没能存下来，可以再试一次。', 120), style: { size: 'body' } },
      ],
    }
  }
  const meta = {
    record: { title: '已记住这次学习', badge: '学习记忆', tone: 'good' },
    mistake: { title: '已记入常犯错因', badge: '错因本', tone: 'warn' },
    vocab: { title: '已收入生词本', badge: '生词本', tone: 'info' },
  }[value.kind] || { title: '已保存', badge: '学习搭子', tone: 'good' }

  const children = [
    { type: 'badge', text: meta.badge, tone: meta.tone },
    {
      type: 'text',
      text: shortText(value.headline || value.message || '已保存在本机。', 120),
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
  const summaryFallback = `记住 ${rec} 条 · 待改错因 ${err} 个 · 生词 ${voc} 个`
  const children = [
    {
      type: 'text',
      text: summaryFallback,
      spans: [
        { text: '记住 ', color: 'gray' },
        { text: String(rec), color: 'accent', weight: 'semibold', mono: true },
        { text: ' 条 · 错因 ', color: 'gray' },
        { text: String(err), color: err > 0 ? 'amber' : 'gray', weight: 'semibold', mono: true },
        { text: ' · 生词 ', color: 'gray' },
        { text: String(voc), color: 'accent', weight: 'semibold', mono: true },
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
      text: '还没攒下太多记忆，正常刷题聊天就会慢慢记住你。',
      tone: 'muted',
      style: { size: 'caption' },
    })
  }
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title: `学习记忆 · ${err} 个待改错因`,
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
      text: '生词本还是空的，遇到生词直接发给我就行。',
      tone: 'muted',
      style: { size: 'caption' },
    })
  }
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    title: shortText(value?.headline || '生词本', 40),
    style: { card: 'surface', padding: 'M', gap: 'S' },
    children,
  }
}

// ── Native panel 1: Memory & Errors ─────────────────────────────────────────

export function memoryPanelData(store, locale) {
  const en = isEn(locale)
  const stats = store.getStats()
  const rawContext = store.getLearnerContext()
  const contextText = rawContext
    ? shortText(rawContext.replace(/#{1,3}\s*/g, '').replace(/\n+/g, ' · '), 420)
    : en
      ? 'Not summarized yet. Chat a few rounds and tap Refresh whenever you like.'
      : '还没整理出画像。正常聊几轮或记完错题后点下面「整理最新记忆」，新窗口就会记住你。'

  const mistakes = store.listMistakes({ status: 'active', limit: 10 })
  const mistakeItems = mistakes.map((m) => ({
    title: shortText(m.title, 34),
    subtitle: shortText([m.subject, m.detail].filter(Boolean).join(' · ') || (en ? 'Tap to practice' : '点一下出同类题'), 54),
    trailing: en ? `${m.count}x` : `${m.count}次`,
    icon: 'bug',
    tone: m.count >= 3 ? 'warn' : undefined,
    action: { id: 'practice-mistake', args: { id: m.id, title: shortText(m.title, 34) } },
  }))

  const resolveItems = mistakes.slice(0, 6).map((m) => ({
    title: shortText(m.title, 32),
    subtitle: en ? 'Mark fixed' : '点一下划走',
    trailing: en ? 'Fixed' : '已改掉',
    icon: 'check',
    action: { id: 'resolve-mistake', args: { id: m.id } },
  }))

  const records = store.listRecords({ limit: 8 })
  const recordItems = records.map((r) => ({
    title: shortText(r.topic || r.subject_label || (en ? 'Study note' : '学习记录'), 28),
    subtitle: shortText(r.summary, 64),
    trailing: String(r.occurred_on || r.received_at || '').slice(5, 10),
    icon: 'note',
  }))

  const heroFallback = en
    ? `${stats.records} notes · ${stats.activeMistakes} errors · ${stats.vocabCount} words`
    : `记住 ${stats.records} 条 · 待改 ${stats.activeMistakes} 错因 · ${stats.vocabCount} 难词`
  const heroSpans = en
    ? [
        { text: String(stats.records), color: 'accent', weight: 'semibold', mono: true },
        { text: ' notes · ', color: 'gray' },
        { text: String(stats.activeMistakes), color: stats.activeMistakes > 0 ? 'amber' : 'gray', weight: 'semibold', mono: true },
        { text: ' errors · ', color: 'gray' },
        { text: String(stats.vocabCount), color: 'accent', weight: 'semibold', mono: true },
        { text: ' words', color: 'gray' },
      ]
    : [
        { text: '记住 ', color: 'gray' },
        { text: String(stats.records), color: 'accent', weight: 'semibold', mono: true },
        { text: ' 条 · 待改 ', color: 'gray' },
        { text: String(stats.activeMistakes), color: stats.activeMistakes > 0 ? 'amber' : 'gray', weight: 'semibold', mono: true },
        { text: ' 错因 · ', color: 'gray' },
        { text: String(stats.vocabCount), color: 'accent', weight: 'semibold', mono: true },
        { text: ' 难词', color: 'gray' },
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
          ? `${stats.pendingReview} new note(s) waiting to be summarized`
          : `有 ${stats.pendingReview} 条新记录，空闲时会自动整理`
        : en
          ? 'Profile is up to date'
          : '记忆画像已是最新',
    mistakeItems,
    resolveItems,
    recordItems,
  }
}

function legacyMemoryView(en) {
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: en ? 'Notes' : '记录', value: { $: 'data.records' } },
          { type: 'metric', label: en ? 'Errors' : '错因', value: { $: 'data.activeMistakes' } },
          { type: 'metric', label: en ? 'Words' : '生词', value: { $: 'data.vocabCount' } },
        ],
      },
      { type: 'callout', tone: 'info', text: { $: 'data.contextText' } },
      {
        type: 'actions',
        items: [
          { label: en ? 'Consolidate' : '整理最新记忆', icon: 'sparkle', action: 'consolidate' },
          { label: en ? 'Copy' : '复制摘要', icon: 'copy', action: 'copy-summary' },
        ],
      },
      { type: 'list', items: { $: 'data.mistakeItems' } },
      { type: 'list', items: { $: 'data.recordItems' } },
    ],
  }
}

export function memoryPanelView(storeOrScope, scopeOrCaps, maybeCaps) {
  // Support both memoryPanelView(store, scope, caps) and legacy (scope, caps).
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
      style: { gap: 'L', padding: 'S' },
      children: [
        {
          type: 'emptyState',
          icon: 'book',
          title: en ? 'Ready when you are' : '刚装好，先聊道题就行',
          message: en
            ? 'Tap Log error above the input or long-press any reply to remember it. Your profile grows quietly here.'
            : '做题时点输入框上方的「记错题」，或长按回复点「记住这段」，这里就会慢慢记住你。',
          action: {
            label: en ? 'Try a prompt' : '试着发一道题',
            icon: 'sparkle',
            action: 'start-chat',
          },
        },
        {
          type: 'collapsible',
          label: en ? 'How it works' : '看看怎么用',
          expanded: false,
          children: [
            {
              type: 'text',
              text: en
                ? 'All notes stay local on your phone. Long-pressing a reply saves it instantly with zero token cost.'
                : '• 点「记错题」：让 AI 帮你揪出最早卡住的错因。\n• 长按回复：一键记住重点或错因，本机秒存不耗额度。\n• 数据全在手机本地，无需注册 GitHub 或配定时任务。',
              tone: 'muted',
              style: { size: 'caption' },
            },
          ],
        },
      ],
    }
  }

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
            label: en ? 'Profile' : 'AI眼里的你',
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
            label: en ? 'Errors' : '常犯错因',
            children: [
              { type: 'list', items: { $: 'data.mistakeItems' } },
              {
                type: 'collapsible',
                label: en ? 'Mark fixed' : '标为已改掉',
                expanded: false,
                children: [{ type: 'list', items: { $: 'data.resolveItems' } }],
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

// ── Native panel 2: Vocab & Anki ────────────────────────────────────────────

export function vocabPanelData(store, locale) {
  const en = isEn(locale)
  const { words, total, anki_summary: anki } = store.listVocab({ limit: 24 })
  const flaggedWords = words.filter((w) => w.flagged)

  const formatWordItem = (w) => ({
    title: shortText(w.word, 30),
    subtitle: shortText(
      [w.meaning, w.mnemonic ? (en ? `Hook: ${w.mnemonic}` : `助记：${w.mnemonic}`) : ''].filter(Boolean).join(' ｜ ') ||
        (en ? 'Tap to toggle flag' : '点一下划/消红旗'),
      60,
    ),
    trailing: w.flagged ? (en ? 'Flag' : '红旗') : w.lapses > 0 ? (en ? `${w.lapses}x` : `忘${w.lapses}次`) : '',
    icon: w.flagged ? 'flag' : 'book',
    tone: w.flagged ? 'warn' : undefined,
    action: { id: 'toggle-flag', args: { word: w.word } },
  })

  const ankiBanner = anki
    ? en
      ? `Suggested limit: ${anki.recommended_new_limit}/day. ${anki.reason}`
      : anki.reason
    : en
      ? 'Tap any word to flag it, then rewrite mnemonics in one tap.'
      : '点任意单词可划/消红旗；要改助记时点「重写红旗助记」。'

  return {
    totalWords: total,
    flaggedCount: flaggedWords.length,
    heroLeftLabel: anki ? (en ? 'New limit' : '明日新词上限') : en ? 'Flagged' : '红旗待改',
    heroLeftValue: anki ? String(anki.recommended_new_limit) : String(flaggedWords.length),
    heroRightLabel: en ? 'Words' : '生词本',
    heroRightValue: `${total}`,
    heroRightCaption: anki
      ? en
        ? `${flaggedWords.length} flagged`
        : `含红旗 ${flaggedWords.length} 词`
      : en
        ? 'Tap to flag'
        : '点词切换红旗',
    ankiBanner: shortText(ankiBanner, 180),
    flaggedItems: flaggedWords.map(formatWordItem),
    wordItems: words.map(formatWordItem),
    tipText: en
      ? 'Copy TSV and import in AnkiDroid with "update existing notes" to keep FSRS history.'
      : '点「复制 Anki 包」后保存为 .tsv，在 AnkiDroid 选「按首列更新现有笔记」导回，不丢复习进度。',
  }
}

function legacyVocabView(en, canPick) {
  const actionItems = []
  if (canPick) actionItems.push({ label: en ? 'Import Anki' : '导入 Anki', icon: 'download', action: 'pick-anki' })
  actionItems.push(
    { label: en ? 'Rewrite flags' : '重写红旗助记', icon: 'sparkle', action: 'rewrite-flags' },
    { label: en ? 'Story quiz' : '用难词编段子', icon: 'chat', action: 'story-quiz' },
    { label: en ? 'Copy TSV' : '复制Anki包', icon: 'copy', action: 'copy-tsv' },
  )
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: en ? 'Words' : '生词本', value: { $: 'data.totalWords' } },
          { type: 'metric', label: en ? 'Flagged' : '红旗词', value: { $: 'data.flaggedCount' } },
        ],
      },
      { type: 'callout', tone: 'info', text: { $: 'data.ankiBanner' } },
      { type: 'actions', items: actionItems },
      { type: 'list', items: { $: 'data.wordItems' } },
    ],
  }
}

export function vocabPanelView(storeOrScope, scopeOrCaps, maybeCaps) {
  const hasStore = storeOrScope && typeof storeOrScope.getStats === 'function'
  const store = hasStore ? storeOrScope : null
  const caps = hasStore ? maybeCaps : scopeOrCaps
  const en = isEn(caps?.locale)
  const canPick = Boolean(caps?.features?.includes?.('files'))

  if (!supportsV2Layout(caps)) return legacyVocabView(en, canPick)

  if (store && isVocabEmpty(store)) {
    return {
      v: 2,
      accent: 'app',
      type: 'stack',
      style: { gap: 'L', padding: 'S' },
      children: [
        {
          type: 'emptyState',
          icon: 'book',
          title: en ? 'No words yet' : '还没有生词',
          message: en
            ? 'Save words in chat or import an AnkiDroid backup (.colpkg without media / .tsv). Read-only; skips personal hooks.'
            : '平时聊天遇到生词随手收进来，或直接导入 AnkiDroid 备份（.colpkg 取消媒体 / .tsv）。严格只读，不读私人助记。',
          action: canPick
            ? { label: en ? 'Import Anki' : '导入 Anki', icon: 'download', action: 'pick-anki' }
            : { label: en ? 'Start words' : '先来5个词', icon: 'sparkle', action: 'story-quiz' },
        },
        ...(canPick
          ? [
              {
                type: 'actions',
                items: [{ label: en ? 'Pick 5 words' : '没装Anki？先来5个词', icon: 'sparkle', action: 'story-quiz' }],
              },
            ]
          : []),
      ],
    }
  }

  const primaryActions = []
  if (canPick) {
    primaryActions.push({ label: en ? 'Import Anki' : '导入 Anki', icon: 'download', action: 'pick-anki' })
  } else {
    primaryActions.push({ label: en ? 'Story quiz' : '用难词编段子', icon: 'chat', action: 'story-quiz' })
  }
  primaryActions.push({ label: en ? 'Rewrite flags' : '重写红旗助记', icon: 'sparkle', action: 'rewrite-flags' })

  const moreItems = []
  if (canPick) {
    moreItems.push({ label: en ? 'Story quiz' : '用难词编段子', icon: 'chat', action: 'story-quiz' })
  }
  moreItems.push({ label: en ? 'Copy TSV' : '复制 Anki 包', icon: 'copy', action: 'copy-tsv' })

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    style: { gap: 'M' },
    children: [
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
        style: { card: 'surface', padding: 'M' },
        children: [{ type: 'text', text: { $: 'data.ankiBanner' }, style: { size: 'caption' } }],
      },
      { type: 'actions', items: primaryActions },
      {
        type: 'tabs',
        items: [
          {
            label: en ? 'Flagged' : '红旗待改',
            children: [{ type: 'list', items: { $: 'data.flaggedItems' } }],
          },
          {
            label: en ? 'All words' : '全部难词',
            children: [{ type: 'list', items: { $: 'data.wordItems' } }],
          },
        ],
      },
      {
        type: 'collapsible',
        label: en ? 'More · Export Anki' : '更多 · 导回 Anki',
        expanded: false,
        children: [
          { type: 'actions', items: moreItems },
          { type: 'text', text: { $: 'data.tipText' }, tone: 'muted', style: { size: 'caption' } },
        ],
      },
    ],
  }
}
