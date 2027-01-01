/**
 * dsh-go-study (学习搭子 · FSRS 闪卡 / 错因本 / Anki)
 *
 * Host entry for DeepSeek Harness & DSH Go.
 * Only `tools` is in top-level `inject`; `systemPrompt`, `commands`, and `dshGo`
 * are injected optionally so the plugin starts cleanly on every host.
 */
import { readFileSync, statSync } from 'node:fs'
import {
  analyzeAnkiCollection,
  discoverAnkiFile,
  exportAnkiTsvToDownload,
  exportAnkiUpdateTsv,
  exportJsonBackupToDownload,
  extractSqliteFromArchive,
  parseVocabDelimited,
  readAnkiFileSnapshot,
} from './anki.mjs'
import { buildStudyPromptBlock, DEFAULT_PROMPT_BUDGET } from './prompt.mjs'
import {
  buildAskAiMnemonicPrompt,
  consolidateMemory,
  createAutoArchiver,
  createAutoReviewer,
  extractMistakeFromDialogue,
  extractRecentDialogue,
  rewriteFlaggedMnemonics,
  rewriteSingleMnemonic,
} from './reviewer.mjs'
import { validateMistakeCandidate } from './sanitizer.mjs'
import { createStudyStore } from './store.mjs'
import { registerStudyTools } from './tools.mjs'
import {
  buildStripData,
  isMemoryEmpty,
  isVocabEmpty,
  memoryPanelData,
  memoryPanelView,
  vocabPanelData,
  vocabPanelView,
} from './views.mjs'
import { getWordPack } from './wordbooks.mjs'

export const name = 'dsh-go-study'
export const inject = ['tools']

const AUTO_SYNC_COOLDOWN_MS = 10_000
const DEFAULT_TOAST_COOLDOWN_MS = 4_500
const MAX_COPY_CHARS = 7_900
const MAX_LINK_URL_CHARS = 2_000
const REPO_ISSUES_URL = 'https://github.com/wysking/postgrad-study-engine/issues'
const MAX_VOCAB_LIST_LIMIT = 30_000

function clipByLines(text, maxChars = MAX_COPY_CHARS, suffix = '') {
  const s = String(text || '')
  if (s.length <= maxChars) return { text: s, truncated: false }
  const budget = Math.max(100, maxChars - suffix.length)
  const slice = s.slice(0, budget)
  const lastNl = slice.lastIndexOf('\n')
  const cut = lastNl >= Math.floor(budget * 0.5) ? slice.slice(0, lastNl) : slice
  return { text: `${cut}${suffix}`, truncated: true }
}

let cachedPluginVersion = ''
function getPluginVersion() {
  if (cachedPluginVersion) return cachedPluginVersion
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    cachedPluginVersion = typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : 'unknown'
  } catch {
    cachedPluginVersion = 'unknown'
  }
  return cachedPluginVersion
}

function buildFeedbackReport(store, values = {}, en = false) {
  const kindRaw = String(values['data.feedbackForm.kind'] || 'bug').trim()
  const kindMap = en
    ? { bug: 'Bug Report', feature: 'UX Suggestion', vocab: 'Vocab Fix' }
    : { bug: 'Bug 反馈', feature: '体验建议', vocab: '词库纠错' }
  const kindLabel = kindMap[kindRaw] || kindMap.bug
  const detail = String(values['data.feedbackForm.detail'] || '').trim().slice(0, 1000)
  const includeDiag = values['data.feedbackForm.includeDiag'] !== false
  const version = getPluginVersion()
  const lines = en
    ? [
        `## ${kindLabel}`,
        '',
        detail || '(Please describe the issue or reproduction steps here.)',
      ]
    : [
        `## ${kindLabel}`,
        '',
        detail || '（请在这里补充遇到的问题、触发操作或复现步骤）',
      ]
  if (includeDiag) {
    const stats = store.getStats()
    const st = store.getSettings()
    lines.push(
      '',
      en ? '## Anonymous diagnostics' : '## 匿名运行信息（不含学习内容）',
      `- plugin: dsh-go-study v${version}`,
      `- node: ${process.version}`,
      `- stats: vocab=${stats.vocabCount}, activeMistakes=${stats.activeMistakes}, records=${stats.records}, hasContext=${stats.hasContext}`,
      `- settings: adaptive=${st.adaptive_pacing}, budget=${st.daily_budget_minutes}m, dailyNew=${st.daily_new_limit}, retention=${st.fsrs_retention}, autoArchive=${st.auto_archive}, autoConsolidate=${st.auto_consolidate}`,
    )
  }
  const titleSnippet = detail ? shortText(detail, 36) : en ? 'User feedback' : '用户反馈'
  const issueTitle = `[dsh-go-study v${version}] ${kindLabel}: ${titleSnippet}`
  const report = lines.join('\n')
  const label = kindRaw === 'bug' ? 'bug' : 'enhancement'
  const makeUrl = (bodyText) =>
    `${REPO_ISSUES_URL}/new?title=${encodeURIComponent(issueTitle)}&body=${encodeURIComponent(bodyText)}&labels=${encodeURIComponent(label)}`
  let url = makeUrl(report)
  if (url.length > MAX_LINK_URL_CHARS) {
    const fallbackNote = en
      ? '(Full report copied to clipboard — please paste it here.)'
      : '（完整报告已复制到剪贴板，请直接在此粘贴）'
    url = makeUrl(fallbackNote)
    if (url.length > MAX_LINK_URL_CHARS) {
      url = `${REPO_ISSUES_URL}/new?labels=${encodeURIComponent(label)}`
    }
  }
  return { report, url, issueTitle }
}

function shortText(text, maxChars) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxChars) return s
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`
}

function clipMessageSnippet(raw) {
  return String(raw || '')
    .replace(/```dsh-ui[\s\S]*?```/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function firstLineTitle(raw, fallback) {
  const cleaned = clipMessageSnippet(raw)
  const piece = cleaned.split(/[。！？!?\n]/)[0]?.trim() || cleaned
  return (piece || fallback).slice(0, 36)
}

function isEnglish(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en')
}

function resolveSessionIdFromPromptCtx(promptCtx) {
  return (
    promptCtx?.agent?.session?.id ||
    promptCtx?.scope?.session?.id ||
    promptCtx?.session?.id ||
    promptCtx?.sessionId ||
    ''
  )
}

function buildStoryQuizPrompt(store, locale) {
  const en = isEnglish(locale)
  const hard = store.listVocab({ onlyHard: true, limit: 6 }).words
  const picked = hard.length ? hard : store.listVocab({ limit: 6 }).words
  if (picked.length === 0) {
    return en
      ? 'My vocab deck is empty. Give me 5 useful everyday words to start and save them.'
      : '我词本还是空的，先挑 5 个实用高频词帮我存进词本吧。'
  }
  const wordList = picked.map((w) => (w.meaning ? `${w.word}（${w.meaning.slice(0, 24)}）` : w.word)).join('、')
  return en
    ? `Use these tricky words in one short funny paragraph, then quiz me on 2 of them with a dsh-ui quiz card: ${wordList}`
    : `用这几个总忘的词编一个好笑的小短文（标出中文意思），最后出 1 道选择题考考我：${wordList}`
}

function applyAnkiAnalysisToStore(store, analysis, sourceLabel) {
  const mergedWords = [
    ...analysis.flagged_words,
    ...analysis.stubborn_words.filter(
      (sw) => !analysis.flagged_words.some((fw) => fw.word.toLowerCase() === sw.word.toLowerCase()),
    ),
  ]
  store.saveAnkiSnapshot(
    {
      target_deck: analysis.target_deck,
      recommended_new_limit: analysis.decision.recommended_limit,
      reason: analysis.decision.reason,
      overload_brake: analysis.decision.overload_brake,
      regime: analysis.decision.regime,
      damping_alpha: analysis.decision.damping_alpha,
      effective_strain_rate: analysis.decision.effective_strain_rate,
      kappa: analysis.decision.kappa,
      peak_expected_reviews: analysis.decision.peak_expected_reviews,
      again_rate_3d: analysis.decision.effective_strain_rate,
      due_tomorrow: analysis.decision.telemetry.tomorrow_due_reviews,
      stubborn_count: analysis.stubborn_words.length,
      flagged_count: analysis.flagged_words.length,
    },
    mergedWords,
  )
  store.addRecord(
    {
      summary: analysis.record_summary,
      subject_label: 'vocab',
      topic: 'Anki 复习同步',
      source_ref: sourceLabel || 'AnkiDroid',
    },
    { dedupeByHash: true },
  )
}

function handleSlashCommand(store, rawInput, invocation) {
  const input = String(rawInput || '').trim()
  const sessionId = invocation?.session?.id || invocation?.sessionId || ''
  if (!input || input === 'status') {
    const s = store.getStats()
    const st = store.getSettings()
    const prog = store.getVocabProgress()
    const modeText = store.isStudySession(sessionId) ? '开启' : '本对话已暂停'
    const pacingLine = st.adaptive_pacing
      ? `- 防雪崩控量：开启（今日新词上限 ${prog.todayBaseLimit} / 预算 ${st.daily_budget_minutes} 分 / 档位 ${prog.adaptivePlan?.regime || 'time_bound'}）`
      : `- 防雪崩控量：关闭（固定每日 ${st.daily_new_limit} 新词）`
    return [
      `学习搭子当前状态（学习模式：${modeText}）：`,
      `- 词本：${s.vocabCount} 词（标红旗 ${s.flaggedWords} 词）`,
      pacingLine,
      `- 待改错因：${s.activeMistakes} 条（已改掉 ${s.resolvedMistakes} 条）`,
      `- 学习记录：${s.records} 条（待整理 ${s.pendingReview} 条）`,
      `- 后台自动归档：${st.auto_archive ? '开' : '关'} ｜ 自动整理画像：${st.auto_consolidate ? '开' : '关'}`,
      s.recommendedNewLimit !== null ? `- Anki 明日建议新词上限：${s.recommendedNewLimit} 个` : '',
      '指令：/study on | off | add <词条> <释义> | export',
    ]
      .filter(Boolean)
      .join('\n')
  }
  if (input === 'on' || input === 'off') {
    const enable = input === 'on'
    store.setStudySession(sessionId, enable)
    return sessionId
      ? enable
        ? '已为当前对话开启学习模式。'
        : '已暂停当前对话的学习模式（不再注入学习提示词）。'
      : enable
        ? '已开启新对话默认学习模式。'
        : '已关闭新对话默认学习模式。'
  }
  if (input === 'export') {
    return store.exportMarkdownSummary()
  }
  if (input.startsWith('add ')) {
    const rest = input.slice(4).trim()
    const spaceIdx = rest.indexOf(' ')
    const word = (spaceIdx > 0 ? rest.slice(0, spaceIdx) : rest).trim()
    const meaning = (spaceIdx > 0 ? rest.slice(spaceIdx + 1) : '').trim()
    if (!word) return '格式：/study add <词条> <释义>'
    store.upsertWord({ word, meaning, source: 'command' })
    return `已把「${word}」${meaning ? `（${meaning}）` : ''}放进词本。`
  }
  return '可用指令：/study ｜ /study on ｜ /study off ｜ /study add <词条> <释义> ｜ /study export'
}

export function apply(ctx, options = {}) {
  const store = createStudyStore(options.storeRoot ? { rootDir: options.storeRoot } : {})
  // Respect explicit host options if provided; otherwise default OFF from persisted settings.
  const autoArchiveEnabled = () =>
    options.autoArchive === true ? true : options.autoArchive === false ? false : store.getSettings().auto_archive
  const autoConsolidateEnabled = () =>
    options.autoConsolidate === true
      ? true
      : options.autoConsolidate === false
        ? false
        : store.getSettings().auto_consolidate
  const promptBudget = Number(options.promptBudgetChars) || DEFAULT_PROMPT_BUDGET
  const ankiMinutes = Number(options.ankiTargetMinutes) || 0
  const ankiDeck = typeof options.ankiTargetDeck === 'string' ? options.ankiTargetDeck : ''
  const ankiScanConfig = options.ankiScanConfig || undefined
  const tsvExportDirs = options.tsvExportDirs || undefined

  const buildAnkiAdaptiveConfig = () => {
    const settings = store.getSettings()
    const cap = Math.max(0, settings.daily_new_limit)
    const budget = ankiMinutes || settings.daily_budget_minutes || 15
    return {
      daily_budget_minutes: budget,
      desired_retention: settings.fsrs_retention,
      max_new_per_day: cap,
      min_cruise_new_per_day: Math.min(4, cap),
      recovery_floor_new_per_day: Math.min(6, cap),
      target_deck: ankiDeck,
    }
  }

  const vocabUiStates = new Map()
  const memoryUiStates = new Map()
  const getMemoryUi = (scope) => {
    const key = scope?.sessionId || '_default'
    let state = memoryUiStates.get(key)
    if (!state) {
      state = { pendingDeleteMistakeId: '', pendingDeleteRecordId: '' }
      memoryUiStates.set(key, state)
    }
    return state
  }
  const toastCooldownMs = Number.isFinite(options.toastCooldownMs) ? Math.max(0, options.toastCooldownMs) : DEFAULT_TOAST_COOLDOWN_MS
  const nowMsFn = typeof options.nowMs === 'function' ? options.nowMs : () => Date.now()
  const lastToastAtMs = new Map()
  const emitToast = (channel, text, { force = false } = {}) => {
    const clipped = shortText(text, 40)
    if (!clipped) return null
    const now = nowMsFn()
    const last = lastToastAtMs.get(channel) ?? -Infinity
    if (!force && toastCooldownMs > 0 && now - last < toastCooldownMs) {
      return null
    }
    lastToastAtMs.set(channel, now)
    return { type: 'toast', text: clipped }
  }
  const withToast = (channel, effects, text, opts) => {
    const base = Array.isArray(effects) ? effects.slice() : [effects]
    const toast = emitToast(channel, text, opts)
    if (toast) base.push(toast)
    return base
  }
  const getVocabUi = (scope) => {
    const key = scope?.sessionId || '_default'
    let state = vocabUiStates.get(key)
    if (!state) {
      state = {
        currentWord: '',
        revealed: false,
        cardShownAtMs: Date.now(),
        selectedPack: 'postgrad',
        searchQuery: '',
        searchFilter: 'all',
        page: 1,
        ankiHint: '',
        pendingDeleteWord: '',
      }
      vocabUiStates.set(key, state)
    }
    return state
  }

  let lastAutoSyncCheckMs = 0
  const syncFromFilePath = (filePath, label, { onlyIfChanged = false } = {}) => {
    const saved = store.getAnkiSource()
    const st = statSync(filePath)
    if (
      onlyIfChanged &&
      saved &&
      saved.path === filePath &&
      Number(saved.mtime_ms) === Number(st.mtimeMs) &&
      Number(saved.size) === Number(st.size)
    ) {
      return { changed: false, stat: st }
    }
    const snap = readAnkiFileSnapshot(filePath, {
      config: buildAnkiAdaptiveConfig(),
    })
    applyAnkiAnalysisToStore(store, snap.analysis, label || snap.stat.name)
    store.setAnkiSource({
      path: filePath,
      label: label || snap.stat.name,
      mtimeMs: snap.stat.mtimeMs,
      size: snap.stat.size,
    })
    return { changed: true, analysis: snap.analysis, stat: snap.stat }
  }

  const maybeAutoSyncAnki = () => {
    const now = Date.now()
    if (now - lastAutoSyncCheckMs < AUTO_SYNC_COOLDOWN_MS) return false
    lastAutoSyncCheckMs = now
    const saved = store.getAnkiSource()
    if (!saved?.path) return false
    try {
      const res = syncFromFilePath(saved.path, saved.label, { onlyIfChanged: true })
      return res.changed
    } catch {
      return false
    }
  }

  const effectiveScanConfig = () => {
    const customPath = store.getSettings().anki_custom_path
    return {
      ...(ankiScanConfig || {}),
      ...(customPath ? { customPath } : {}),
    }
  }

  // 1. Register the 3 core tools + read-only tool cards.
  registerStudyTools(ctx, store)

  // 2. Background tasks default OFF (user-controlled toggles in Settings; reasoning disabled).
  const autoReviewer = createAutoReviewer(store, ctx, autoConsolidateEnabled, {
    idleDelayMs: options.idleDelayMs,
    minPending: options.minPendingForIdle,
  })
  const autoArchiver = createAutoArchiver(store, ctx, autoArchiveEnabled, {
    debounceMs: options.archiveDebounceMs,
    autoReviewer,
  })
  ctx.effect(() => () => {
    autoArchiver.dispose()
    autoReviewer.dispose()
  })
  ctx.on('session/event', (session, event) => {
    autoReviewer.notifyActivity()
    autoArchiver.onSessionEvent(session, event)
  })

  // 3. Optional per-session system-prompt memory block (0 chars when session study mode is off).
  ctx.inject(['systemPrompt'], (sctx) => {
    const sp = sctx.get('systemPrompt')
    const entry = {
      name: 'dsh-go-study:memory',
      interpolate: false,
      order: 280,
      text: (promptCtx) => {
        const sid = resolveSessionIdFromPromptCtx(promptCtx)
        if (!store.isStudySession(sid)) return ''
        return buildStudyPromptBlock(store, promptBudget)
      },
    }
    if (typeof sp?.context === 'function') {
      const dispose = sp.context(entry)
      if (typeof dispose === 'function') sctx.effect(() => dispose)
    } else if (typeof sp?.section === 'function') {
      const dispose = sp.section({ ...entry, order: -40 })
      if (typeof dispose === 'function') sctx.effect(() => dispose)
    }
  })

  // 4. Optional /study slash command.
  ctx.inject(['commands'], (sctx) => {
    const commands = sctx.get('commands')
    if (typeof commands?.register !== 'function') return
    const dispose = commands.register({
      name: 'study',
      description: '查看学习记忆、开关学习模式、快速加词或导出摘要',
      input: { hint: 'on | off | add <词条> <释义> | export' },
      handler: async (invocation) => ({
        kind: 'message',
        text: handleSlashCommand(store, invocation?.rawInput, invocation),
      }),
    })
    if (typeof dispose === 'function') sctx.effect(() => dispose)
  })

  // 5. Optional DSH Go native UI slots (never in top-level inject).
  ctx.inject(['dshGo'], (sctx) => {
    const watch = (push) => {
      push()
      return store.subscribe(push)
    }

    sctx.dshGo.strip('study-status', (scope, emit, caps) =>
      watch(() =>
        emit(
          buildStripData(store.getStats(), caps?.locale, {
            studyEnabled: store.isStudySession(scope?.sessionId),
          }),
        ),
      ),
    )

    // Session action: toggle study mode per conversation (right sidebar / long-press session list).
    sctx.dshGo.on('toggle-study-mode', (scope, event) => {
      const en = isEnglish(event?.locale)
      const next = store.toggleStudySession(scope?.sessionId)
      return withToast(
        'study-memory',
        [{ type: 'refresh', id: 'study-memory' }],
        en
          ? next
            ? 'Study mode on for this chat'
            : 'Study mode paused for this chat'
          : next
            ? '本对话已开启学习模式'
            : '本对话已暂停学习模式',
      )
    })

    // Capsule 2: smart error-cause logger (silent distill on active chat, native form on blank chat).
    sctx.dshGo.on('log-mistake', (scope, event) => {
      const en = isEnglish(event?.locale)
      let events = []
      try {
        const session = ctx.get('sessions')?.get?.(scope?.sessionId)
        if (typeof session?.snapshotEvents === 'function') {
          events = session.snapshotEvents()
        }
      } catch {
        events = []
      }
      const dialogue = extractRecentDialogue(events, 6)
      if (!dialogue.hasSubstantiveChat) {
        return { type: 'open', page: 'panel:study-memory' }
      }
      return {
        pending: { label: en ? 'Logging error…' : '正在提炼错因…', timeoutMs: 45_000 },
        result: async (signal) => {
          const existingMistakes = store.listMistakes({ status: 'all', limit: 15 })
          const extracted = await extractMistakeFromDialogue(dialogue.turns, ctx, { signal, existingMistakes })
          if (extracted.status !== 'ok') {
            return { toast: shortText(extracted.reason || (en ? 'No clear mistake found' : '没检测到明确错因，未写入'), 40) }
          }
          if (extracted.handoff) {
            store.saveHandoff(extracted.handoff)
          }
          let toastText = ''
          if (extracted.matched_mistake_id && (extracted.outcome === 'independent_pass' || extracted.outcome === 'assisted_pass')) {
            const rev = store.recordMistakeOutcome(extracted.matched_mistake_id, extracted.outcome, {
              note: extracted.summary || extracted.title,
              locale: event?.locale,
            })
            if (rev) {
              toastText = en
                ? shortText(
                    rev.outcome === 'independent_pass'
                      ? `Passed! Next in ${rev.intervalLabel}`
                      : 'Hinted pass; recheck tomorrow',
                    40,
                  )
                : shortText(
                    rev.outcome === 'independent_pass'
                      ? `独立通过！下次 ${rev.intervalLabel}后复测`
                      : '看提示通过，次日再确认',
                    40,
                  )
            }
          } else {
            const res = store.addOrBumpMistake({
              title: extracted.title,
              detail: extracted.detail,
              subject: extracted.subject,
              category: extracted.category,
              first_divergence: extracted.first_divergence,
              check_cue: extracted.check_cue,
              matchedMistakeId: extracted.matched_mistake_id,
              allowSkip: true,
            })
            if (res.skipped || !res.mistake) {
              return { toast: shortText(res.reason || (en ? 'Skipped non-mistake note' : '这段内容不像错因，未写入'), 40) }
            }
            const { mistake, bumped, relapsed } = res
            if (extracted.summary) {
              store.addRecord(
                {
                  summary: extracted.summary,
                  subject_label: extracted.subject || undefined,
                  topic: mistake.title,
                  source_ref: 'quick-log',
                },
                { dedupeByHash: true },
              )
            }
            toastText = en
              ? shortText(bumped ? `Merged (${mistake.count}x): ${mistake.title}` : `Logged: ${mistake.title}`, 40)
              : shortText(
                  bumped
                    ? relapsed
                      ? `复发(${mistake.count}次)已回流：${mistake.title}`
                      : `已归并(${mistake.count}次)：${mistake.title}`
                    : `已记下错因：${mistake.title}`,
                  40,
                )
          }
          const memUi = getMemoryUi(scope)
          return [
            { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale, scope, memUi) },
            { type: 'toast', text: toastText || (en ? 'Updated mistake book' : '错因本已更新') },
          ]
        },
      }
    })

    // Message long-press actions (0-token instant local save).
    sctx.dshGo.on('remember-reply', (scope, event) => {
      const en = isEnglish(event?.locale)
      const snippet = clipMessageSnippet(scope?.message).slice(0, 1200)
      if (!snippet) return { toast: en ? 'No message text to save' : '没有可保存的文字内容' }
      store.addRecord({ summary: snippet, source_ref: 'chat-message' }, { dedupeByHash: true })
      return { toast: en ? 'Saved to study memory' : '已记住这段学习内容' }
    })

    sctx.dshGo.on('save-mistake', (scope, event) => {
      const en = isEnglish(event?.locale)
      const snippet = clipMessageSnippet(scope?.message)
      if (!snippet) return { toast: en ? 'No message text to save' : '没有可保存的文字内容' }
      const title = firstLineTitle(snippet, '')
      const checked = validateMistakeCandidate({ title, detail: snippet.slice(0, 400) })
      if (!checked.ok) {
        return { toast: shortText(en ? 'Not a valid mistake note' : checked.reason, 40) }
      }
      const res = store.addOrBumpMistake({
        title: checked.cleaned.title,
        detail: checked.cleaned.detail,
        category: checked.cleaned.category,
        allowSkip: true,
      })
      if (res.skipped || !res.mistake) {
        return { toast: en ? 'Not a valid mistake note' : '这段内容不像错因，未写入' }
      }
      const { mistake, bumped } = res
      return {
        toast: en
          ? bumped
            ? `Logged again (${mistake.count}x)`
            : 'Saved to mistake book'
          : bumped
            ? `已归并错因（${mistake.count} 次）`
            : '已记入错因本',
      }
    })

    // Panel 1: Study memory, errors & settings.
    sctx.dshGo.panel('study-memory', {
      view: (scope, caps) => memoryPanelView(store, scope, caps, getMemoryUi(scope)),
      data: (scope, emit, caps) => watch(() => emit(memoryPanelData(store, caps?.locale, scope, getMemoryUi(scope)))),
      actions: {
        'save-settings': (scope, event) => {
          const en = isEnglish(event?.locale)
          const values = event?.value?.values || {}
          if (typeof values['data.settingsForm.sessionStudyMode'] === 'boolean') {
            store.setStudySession(scope?.sessionId, values['data.settingsForm.sessionStudyMode'])
          }
          store.updateSettings({
            ...(typeof values['data.settingsForm.defaultStudyMode'] === 'boolean'
              ? { default_study_mode: values['data.settingsForm.defaultStudyMode'] }
              : {}),
            ...(typeof values['data.settingsForm.autoArchive'] === 'boolean'
              ? { auto_archive: values['data.settingsForm.autoArchive'] }
              : {}),
            ...(typeof values['data.settingsForm.autoConsolidate'] === 'boolean'
              ? { auto_consolidate: values['data.settingsForm.autoConsolidate'] }
              : {}),
          })
          return withToast(
            'study-memory',
            [{ type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale, scope) }],
            en ? 'Settings saved' : '设置已保存',
          )
        },
        'archive-now': (scope, event) => {
          const en = isEnglish(event?.locale)
          let session
          try {
            session = ctx.get('sessions')?.get?.(scope?.sessionId)
          } catch {
            session = undefined
          }
          if (!session || typeof session.snapshotEvents !== 'function') {
            return { toast: en ? 'Chat once first, then tap Archive' : '先在聊天里做道题，再来一键整理' }
          }
          const events = session.snapshotEvents()
          const dialogue = extractRecentDialogue(events, 8)
          if (!dialogue.hasSubstantiveChat) {
            return { toast: en ? 'No practice chat yet in this session' : '当前对话还没做题，聊完点这里整理' }
          }
          return {
            pending: { label: en ? 'Archiving chat…' : '正在整理刚才的题…', timeoutMs: 45_000 },
            result: async (signal) => {
              const res = await autoArchiver.archiveSession(session, { force: true, signal })
              if (res.status === 'archived') {
                const countText = en
                  ? `Saved ${res.addedMistakes} mistake(s), ${res.addedWords} word(s)`
                  : res.firstMistakeTitle
                    ? shortText(`已归档错因：${res.firstMistakeTitle}`, 40)
                    : '已归档这次学习内容'
                return [
                  { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale, scope) },
                  { type: 'toast', text: countText },
                ]
              }
              if (res.status === 'irrelevant') {
                return { toast: en ? 'No study items found in this chat' : '这段对话像日常闲聊，没记进错因本' }
              }
              if (res.status === 'no_model') {
                return { toast: en ? 'No default model configured yet' : '还没配默认模型，暂时无法提炼' }
              }
              return { toast: en ? 'Nothing new to archive right now' : '暂时没有新内容可归档' }
            },
          }
        },
        'add-mistake': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const values = event?.value?.values || {}
          const title = String(values['data.mistakeForm.title'] || '').trim()
          const subject = String(values['data.mistakeForm.subject'] || '').trim()
          const detail = String(values['data.mistakeForm.detail'] || '').trim()
          if (!title) return { toast: en ? 'Enter a mistake cause first' : '先写一句错因再保存' }
          const res = store.addOrBumpMistake({ title, subject, detail, allowSkip: true })
          if (res.skipped || !res.mistake) {
            return { toast: shortText(en ? 'Please enter a concrete mistake' : res.reason, 40) }
          }
          const { mistake, bumped } = res
          return withToast(
            'study-memory',
            [{ type: 'refresh', id: 'study-memory' }],
            en
              ? bumped
                ? `Merged (${mistake.count}x)`
                : `Saved: ${mistake.title}`
              : bumped
                ? `已归并（${mistake.count} 次）：${mistake.title}`
                : `已记下：${mistake.title}`,
          )
        },
        consolidate: (scope, event) => ({
          pending: { label: isEnglish(event?.locale) ? 'Refreshing…' : '正在整理记忆…', timeoutMs: 60_000 },
          result: async (signal) => {
            const en = isEnglish(event?.locale)
            const res = await consolidateMemory(store, ctx, { signal, force: true })
            if (res.status === 'updated') {
              return [
                { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale, scope) },
                { type: 'toast', text: shortText(en ? `Updated (${res.processed} notes)` : `已更新画像（整理 ${res.processed} 条）`, 40) },
              ]
            }
            return { toast: shortText(res.reason || (en ? 'Nothing new to refresh' : '暂时没有新内容'), 40) }
          },
        }),
        'copy-summary': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const raw = store.exportMarkdownSummary()
          const suffix = en
            ? '\n…(truncated at 8k clipboard limit; use Backup for full data)'
            : '\n…（已按剪贴板上限截断，完整内容请用「备份全部数据」）'
          const clipped = clipByLines(raw, MAX_COPY_CHARS, suffix)
          return [
            { type: 'copy', text: clipped.text },
            {
              type: 'toast',
              text: clipped.truncated
                ? en
                  ? 'Copied summary (truncated at 8k)'
                  : '已复制摘要（超限已截断，完整请备份）'
                : en
                  ? 'Copied memory summary'
                  : '已复制学习记忆摘要',
            },
          ]
        },
        'practice-mistake': (_scope, event) => {
          const title = String(event?.value?.title || '').trim()
          const en = isEnglish(event?.locale)
          return {
            insert: en
              ? `Give me 1 practice question targeting my recurring mistake: "${title}". Wait for my answer before explaining.`
              : `针对我常犯的错因「${title}」，出 1 道同类练习题考考我。先别给答案，等我做完再帮我查错。`,
          }
        },
        'resolve-mistake': (scope, event) => {
          const id = String(event?.value?.id || '')
          const en = isEnglish(event?.locale)
          const memUi = getMemoryUi(scope)
          if (memUi.pendingDeleteMistakeId === id) memUi.pendingDeleteMistakeId = ''
          const updated = id ? store.resolveMistake(id, true, { locale: event?.locale }) : null
          if (!updated) return { toast: en ? 'Mistake not found' : '未找到这条错因' }
          const label = updated.intervalLabel || (en ? '2d' : '2天')
          return withToast(
            'study-memory',
            [{ type: 'refresh', id: 'study-memory' }],
            en ? `Tracking · retest in ${label}` : shortText(`已转入巩固复测（${label}后抽测）`, 40),
          )
        },
        'decrement-mistake': (scope, event) => {
          const id = String(event?.value?.id || '')
          const en = isEnglish(event?.locale)
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteMistakeId = ''
          const res = id ? store.decrementMistake(id) : null
          if (!res) return { toast: en ? 'Mistake not found' : '未找到这条错因' }
          return withToast(
            'study-memory',
            [{ type: 'refresh', id: 'study-memory' }],
            res.deleted
              ? en
                ? 'Removed mistaken entry'
                : '已删除这条误记错因'
              : en
                ? `Count reduced to ${res.mistake.count}x`
                : `已减 1 次（剩余 ${res.mistake.count} 次）`,
          )
        },
        'request-delete-mistake': (scope, event) => {
          const id = String(event?.value?.id || '')
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteMistakeId = id
          return [{ type: 'refresh', id: 'study-memory' }]
        },
        'cancel-delete-mistake': (scope) => {
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteMistakeId = ''
          return [{ type: 'refresh', id: 'study-memory' }]
        },
        'confirm-delete-mistake': (scope, event) => {
          const id = String(event?.value?.id || '')
          const en = isEnglish(event?.locale)
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteMistakeId = ''
          const ok = id ? store.deleteMistake(id) : false
          if (!ok) return { toast: en ? 'Mistake not found' : '未找到这条错因' }
          return withToast(
            'study-memory',
            [{ type: 'refresh', id: 'study-memory' }],
            en ? 'Deleted mistake entry' : '已删除误记错因',
          )
        },
        'delete-mistake': (scope, event) => {
          const id = String(event?.value?.id || '')
          const en = isEnglish(event?.locale)
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteMistakeId = ''
          const ok = id ? store.deleteMistake(id) : false
          if (!ok) return { toast: en ? 'Mistake not found' : '未找到这条错因' }
          return withToast(
            'study-memory',
            [{ type: 'refresh', id: 'study-memory' }],
            en ? 'Deleted mistake entry' : '已删除误记错因',
          )
        },
        'request-delete-record': (scope, event) => {
          const id = String(event?.value?.id || '')
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteRecordId = id
          return [{ type: 'refresh', id: 'study-memory' }]
        },
        'cancel-delete-record': (scope) => {
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteRecordId = ''
          return [{ type: 'refresh', id: 'study-memory' }]
        },
        'confirm-delete-record': (scope, event) => {
          const id = String(event?.value?.id || '')
          const en = isEnglish(event?.locale)
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteRecordId = ''
          const ok = id ? store.deleteRecord(id) : false
          if (!ok) return { toast: en ? 'Note not found' : '未找到这条记录' }
          return withToast(
            'study-memory',
            [{ type: 'refresh', id: 'study-memory' }],
            en ? 'Deleted note' : '已删除这条记录',
          )
        },
        'delete-record': (scope, event) => {
          const id = String(event?.value?.id || '')
          const en = isEnglish(event?.locale)
          const memUi = getMemoryUi(scope)
          memUi.pendingDeleteRecordId = ''
          const ok = id ? store.deleteRecord(id) : false
          if (!ok) return { toast: en ? 'Note not found' : '未找到这条记录' }
          const update = isMemoryEmpty(store)
            ? { type: 'refresh', id: 'study-memory' }
            : { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale, scope, memUi) }
          return withToast('study-memory', [update], en ? 'Deleted note' : '已删除这条记录')
        },
        'backup-data': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const backup = store.exportFullBackup()
          const out = exportJsonBackupToDownload(backup, tsvExportDirs ? { targetDirs: tsvExportDirs } : undefined)
          if (out.ok) {
            return {
              toast: en
                ? shortText(`Backed up to Download/${out.fileName}`, 40)
                : shortText(`已备份到下载目录：${out.fileName}`, 40),
            }
          }
          if (out.json.length > MAX_COPY_CHARS) {
            return {
              toast: en
                ? 'Backup too large; enable file access'
                : '数据较大，请开「访问手机文件」导出',
            }
          }
          return [
            { type: 'copy', text: out.json },
            {
              type: 'toast',
              text: en
                ? 'Storage off; copied backup JSON'
                : '未开文件权限，已复制完整备份 JSON',
            },
          ]
        },
        'pick-backup': () => ({ type: 'pickFile', action: 'backup-selected', maxFiles: 1 }),
        'backup-selected': (scope, event) => {
          const en = isEnglish(event?.locale)
          const selection = event?.value
          if (!selection || selection.status === 'cancelled') return undefined
          if (selection.status === 'error' || !selection.files?.length) {
            return { toast: en ? 'Could not read backup file' : '没能读取备份文件，请重试' }
          }
          try {
            const bytes = sctx.dshGo.readPickedFile(selection.files[0].handle)
            const parsed = JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''))
            const res = store.importFullBackup(parsed)
            return [
              { type: 'refresh', id: 'study-memory' },
              { type: 'refresh', id: 'anki-vocab' },
              {
                type: 'toast',
                text: en
                  ? shortText(`Restored +${res.words}w +${res.mistakes}e +${res.records}n`, 40)
                  : shortText(`已恢复：+${res.words}词 +${res.mistakes}错因 +${res.records}记录`, 40),
              },
            ]
          } catch (err) {
            return { toast: shortText(String(err?.message || (en ? 'Invalid backup JSON' : '备份文件格式无效')), 40) }
          }
        },
        'submit-feedback-github': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const values = event?.value?.values || {}
          const channel = String(values['data.feedbackForm.channel'] || 'github').trim()
          const { report, url } = buildFeedbackReport(store, values, en)
          if (channel === 'copy') {
            return [
              { type: 'copy', text: report },
              {
                type: 'toast',
                text: en ? 'Copied feedback report' : '已复制完整反馈，可直接发给作者',
              },
            ]
          }
          return [
            { type: 'copy', text: report },
            { type: 'link', url },
            {
              type: 'toast',
              text: en ? 'Opening GitHub Issue (report copied)' : '已打开反馈页，并复制报告内容',
            },
          ]
        },
        'copy-feedback': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const { report } = buildFeedbackReport(store, event?.value?.values || {}, en)
          return [
            { type: 'copy', text: report },
            {
              type: 'toast',
              text: en ? 'Copied feedback report' : '已复制反馈报告，可发给作者',
            },
          ]
        },
        'open-issues-page': (_scope, event) => ({
          type: 'link',
          url: REPO_ISSUES_URL,
        }),
        'delete-latest': (scope, event) => {
          const en = isEnglish(event?.locale)
          const latest = store.listRecords({ limit: 1 })[0]
          if (!latest) return { toast: en ? 'No notes to undo' : '没有可撤回的记录' }
          store.deleteRecord(latest.record_id)
          const update = isMemoryEmpty(store)
            ? { type: 'refresh', id: 'study-memory' }
            : { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale, scope) }
          return withToast('study-memory', [update], en ? 'Removed latest note' : '已撤回最新一条记录')
        },
      },
    })

    const handleCardRating = (rating) => (scope, event) => {
      const en = isEnglish(event?.locale)
      const ui = getVocabUi(scope)
      const current = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
      if (!current) return { toast: en ? 'No words due right now' : '今日任务已完成' }
      const rawElapsed = Date.now() - (Number(ui.cardShownAtMs) || Date.now())
      const elapsedMs = Math.max(1000, Math.min(120_000, rawElapsed))
      store.reviewWord(current.word, rating, { locale: event?.locale, elapsedMs })
      const next = store.getFlashcardQueue({ excludeWord: current.word, locale: event?.locale }).current
      ui.currentWord = next?.word || ''
      ui.revealed = false
      ui.cardShownAtMs = Date.now()
      // Silent rating while cards remain avoids DSH Go toast-throttle warnings.
      if (!next) {
        return withToast(
          'anki-vocab',
          [{ type: 'refresh', id: 'anki-vocab' }],
          en ? 'All caught up today!' : '今日背词打卡完成！',
          { force: true },
        )
      }
      return [{ type: 'refresh', id: 'anki-vocab' }]
    }

    // Panel 2: FSRS v4.5 flashcards, full open-source wordbooks, search/paging & sync.
    sctx.dshGo.panel('anki-vocab', {
      view: (scope, caps) => {
        maybeAutoSyncAnki()
        const ui = getVocabUi(scope)
        const queueInfo = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: caps?.locale })
        ui.currentWord = queueInfo.current?.word || ''
        return vocabPanelView(store, scope, caps, ui)
      },
      data: (scope, emit, caps) => {
        maybeAutoSyncAnki()
        return watch(() => {
          const ui = getVocabUi(scope)
          const queueInfo = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: caps?.locale })
          ui.currentWord = queueInfo.current?.word || ''
          emit(vocabPanelData(store, caps?.locale, ui))
        })
      },
      actions: {
        'load-pack': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const values = event?.value?.values || {}
          const packId = String(values['data.packForm.pack'] || ui.selectedPack || 'postgrad').trim()
          const pack = getWordPack(packId)
          if (!pack) return { toast: en ? 'Pick a wordbook first' : '先选一本词书' }
          ui.selectedPack = pack.id
          const { imported, total } = store.importWordPack(pack.id, pack.words)
          const queueInfo = store.getFlashcardQueue({ locale: event?.locale })
          ui.currentWord = queueInfo.current?.word || ''
          ui.revealed = false
          const packLabel = en ? pack.label.en : pack.label.zh
          const toastText = en
            ? imported > 0
              ? `Added ${packLabel} (+${imported}, ${total} total)`
              : `${packLabel} is already in your deck`
            : imported > 0
              ? `已导入「${packLabel}」${imported} 词（共 ${total}）`
              : `「${packLabel}」已全部在词本里`
          return withToast('anki-vocab', [{ type: 'refresh', id: 'anki-vocab' }], toastText)
        },
        'add-word': (scope, event) => {
          const en = isEnglish(event?.locale)
          const values = event?.value?.values || {}
          const word = String(values['data.addWordForm.word'] || '').trim()
          const meaning = String(values['data.addWordForm.meaning'] || '').trim()
          const mnemonic = String(values['data.addWordForm.mnemonic'] || '').trim()
          if (!word) return { toast: en ? 'Enter a word or term first' : '先填上词条再保存' }
          const { word: entry, created } = store.upsertWord({ word, meaning, mnemonic, source: 'manual' })
          const ui = getVocabUi(scope)
          ui.currentWord = entry.word
          ui.revealed = false
          return withToast(
            'anki-vocab',
            [{ type: 'refresh', id: 'anki-vocab' }],
            en
              ? created
                ? `Added: ${entry.word}`
                : `Updated: ${entry.word}`
              : created
                ? `已加入词本：${entry.word}`
                : `已更新：${entry.word}`,
          )
        },
        'reveal-card': (scope) => {
          const ui = getVocabUi(scope)
          ui.revealed = true
          return { type: 'refresh', id: 'anki-vocab' }
        },
        'card-again': handleCardRating('again'),
        'card-hard': handleCardRating('hard'),
        'card-good': handleCardRating('good'),
        'card-easy': handleCardRating('easy'),
        'card-know': handleCardRating('good'),
        'card-forgot': handleCardRating('again'),
        'undo-review': (scope, event) => {
          const en = isEnglish(event?.locale)
          const res = store.undoLastReview()
          if (!res) return { toast: en ? 'Nothing to undo' : '没有可撤销的上一张' }
          const ui = getVocabUi(scope)
          ui.currentWord = res.word.word
          ui.revealed = true
          return withToast(
            'anki-vocab',
            [{ type: 'refresh', id: 'anki-vocab' }],
            en ? `Undid: ${res.word.word}` : `已撤回：${res.word.word}`,
          )
        },
        'boost-new-quota': (scope, event) => {
          const en = isEnglish(event?.locale)
          const progress = store.boostDailyNewQuota(10)
          const ui = getVocabUi(scope)
          ui.currentWord = ''
          ui.revealed = false
          return withToast(
            'anki-vocab',
            [{ type: 'refresh', id: 'anki-vocab' }],
            en
              ? `Added 10 new today (${progress.effectiveNewLimit} cap)`
              : `今日已加练 10 个新词（上限 ${progress.effectiveNewLimit}）`,
          )
        },
        'edit-mnemonic': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
          if (!current) return { toast: en ? 'No card selected' : '没有选中的词条' }
          const nextHook = String(event?.value?.values?.['data.editHookForm.mnemonic'] || '').trim()
          if (!nextHook) return { toast: en ? 'Enter a memory hook first' : '先写上你的记忆钩子再保存' }
          store.updateMnemonic(current.word, nextHook, true, { source: 'user' })
          ui.currentWord = current.word
          ui.revealed = true
          return withToast(
            'anki-vocab',
            [{ type: 'refresh', id: 'anki-vocab' }],
            en ? `Saved hook: ${current.word}` : `已保存我的钩子：${current.word}`,
          )
        },
        'toggle-style-sample': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
          if (!current) return { toast: en ? 'No card selected' : '没有选中的词条' }
          if (!String(current.mnemonic || '').trim()) {
            return { toast: en ? 'Add a hook before saving as style sample' : '先写或生成助记，再收藏为风格样本' }
          }
          const updated = store.toggleStyleSample(current.word)
          ui.currentWord = current.word
          ui.revealed = true
          const saved = Boolean(updated?.style_sample)
          return withToast(
            'anki-vocab',
            [{ type: 'refresh', id: 'anki-vocab' }],
            en
              ? saved
                ? `Saved as style sample: ${current.word}`
                : `Removed style sample: ${current.word}`
              : saved
                ? `已设为 AI 风格参考：${current.word}`
                : `已取消风格参考：${current.word}`,
          )
        },
        'save-fsrs-settings': (scope, event) => {
          const en = isEnglish(event?.locale)
          const values = event?.value?.values || {}
          const rawAdaptive = values['data.fsrsForm.adaptivePacing']
          const rawBudget = values['data.fsrsForm.dailyBudgetMinutes']
          const rawLimit = values['data.fsrsForm.dailyNewLimit']
          const rawRet = values['data.fsrsForm.fsrsRetention']
          const patch = {}
          if (typeof rawAdaptive === 'boolean') {
            patch.adaptive_pacing = rawAdaptive
          }
          if (rawBudget !== undefined && String(rawBudget).trim() !== '') {
            const parsedBudget = Number.parseFloat(String(rawBudget))
            if (Number.isFinite(parsedBudget)) patch.daily_budget_minutes = parsedBudget
          }
          if (rawLimit !== undefined && String(rawLimit).trim() !== '') {
            const parsedLimit = Number.parseInt(String(rawLimit), 10)
            if (Number.isFinite(parsedLimit)) patch.daily_new_limit = parsedLimit
          }
          if (rawRet !== undefined && String(rawRet).trim() !== '') {
            const parsedRet = Number.parseFloat(String(rawRet))
            if (Number.isFinite(parsedRet)) patch.fsrs_retention = parsedRet
          }
          const next = store.updateSettings(patch)
          const ui = getVocabUi(scope)
          const q = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale })
          ui.currentWord = q.current?.word || ''
          ui.cardShownAtMs = Date.now()
          const toastText = next.adaptive_pacing
            ? en
              ? `Saved MPC: ${next.daily_budget_minutes}m, cap ${next.daily_new_limit}, today ${q.progress.todayBaseLimit}`
              : `已启用防雪崩控量：${next.daily_budget_minutes}分/天 · 今日 ${q.progress.todayBaseLimit} 词`
            : en
              ? `Saved: ${next.daily_new_limit}/day, ${Math.round(next.fsrs_retention * 100)}%`
              : `已保存：每日 ${next.daily_new_limit} 新词 · 保留率 ${Math.round(next.fsrs_retention * 100)}%`
          return withToast('anki-vocab', [{ type: 'refresh', id: 'anki-vocab' }], toastText)
        },
        'request-delete-word': (scope, event) => {
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
          if (!current) return undefined
          ui.pendingDeleteWord = current.word
          return [{ type: 'refresh', id: 'anki-vocab' }]
        },
        'cancel-delete-word': (scope) => {
          const ui = getVocabUi(scope)
          ui.pendingDeleteWord = ''
          return [{ type: 'refresh', id: 'anki-vocab' }]
        },
        'confirm-delete-word': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const target = ui.pendingDeleteWord || ui.currentWord
          ui.pendingDeleteWord = ''
          const current = store.getFlashcardQueue({ preferredWord: target, locale: event?.locale }).current
          if (!current) return { toast: en ? 'No word to delete' : '没有可删除的词' }
          store.deleteWord(current.word)
          const next = store.getFlashcardQueue({ locale: event?.locale }).current
          ui.currentWord = next?.word || ''
          ui.revealed = false
          return withToast(
            'anki-vocab',
            [{ type: 'refresh', id: 'anki-vocab' }],
            en ? `Deleted ${current.word}` : `已删除：${current.word}`,
          )
        },
        'delete-word': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          ui.pendingDeleteWord = ''
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
          if (!current) return { toast: en ? 'No word to delete' : '没有可删除的词' }
          store.deleteWord(current.word)
          const next = store.getFlashcardQueue({ locale: event?.locale }).current
          ui.currentWord = next?.word || ''
          ui.revealed = false
          return withToast(
            'anki-vocab',
            [{ type: 'refresh', id: 'anki-vocab' }],
            en ? `Deleted ${current.word}` : `已删除：${current.word}`,
          )
        },
        'clear-all-flags': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const cleared = typeof store.clearAllFlags === 'function' ? store.clearAllFlags() : 0
          return withToast(
            'anki-vocab',
            [{ type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) }],
            en ? `Cleared ${cleared} flag(s)` : `已清空 ${cleared} 个红旗`,
          )
        },
        'reset-word-progress': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
          if (!current) return { toast: en ? 'No word selected' : '没有选中的词条' }
          store.resetWordProgress(current.word)
          ui.currentWord = current.word
          ui.revealed = false
          ui.cardShownAtMs = Date.now()
          return withToast(
            'anki-vocab',
            [{ type: 'refresh', id: 'anki-vocab' }],
            en ? `Reset progress: ${current.word}` : `已重置进度：${current.word}`,
          )
        },
        'ask-ai-mnemonic': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
          if (!current) return { toast: en ? 'No card selected' : '没有选中的词条' }
          return { insert: buildAskAiMnemonicPrompt(current, event?.locale) }
        },
        'backup-data': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const backup = store.exportFullBackup()
          const out = exportJsonBackupToDownload(backup, tsvExportDirs ? { targetDirs: tsvExportDirs } : undefined)
          if (out.ok) {
            return {
              toast: en
                ? shortText(`Backed up to Download/${out.fileName}`, 40)
                : shortText(`已备份到下载目录：${out.fileName}`, 40),
            }
          }
          if (out.json.length > MAX_COPY_CHARS) {
            return {
              toast: en
                ? 'Backup too large; enable file access'
                : '数据较大，请开「访问手机文件」导出',
            }
          }
          return [
            { type: 'copy', text: out.json },
            {
              type: 'toast',
              text: en
                ? 'Storage off; copied backup JSON'
                : '未开文件权限，已复制完整备份 JSON',
            },
          ]
        },
        'card-flag-rewrite': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
          if (!current) return { toast: en ? 'No card selected' : '没有选中的词条' }
          const targetWord = current.word
          return {
            pending: { label: en ? 'Rewriting hook…' : '正在换新助记…', timeoutMs: 45_000 },
            result: async (signal) => {
              const res = await rewriteSingleMnemonic(store, ctx, targetWord, { signal })
              ui.currentWord = targetWord
              ui.revealed = true
              if (res.status === 'updated') {
                return [
                  { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) },
                  { type: 'toast', text: en ? `Updated hook: ${targetWord}` : shortText(`已换助记：${targetWord}`, 40) },
                ]
              }
              return [
                { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) },
                { type: 'toast', text: shortText(res.reason || (en ? 'Flagged for later' : '已标红旗，稍后再试'), 40) },
              ]
            },
          }
        },
        'search-vocab': (scope, event) => {
          const ui = getVocabUi(scope)
          const values = event?.value?.values || {}
          ui.searchQuery = String(values['data.searchForm.query'] ?? '').trim()
          ui.searchFilter = String(values['data.searchForm.filter'] || 'all').trim()
          ui.page = 1
          return { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) }
        },
        'vocab-prev-page': (scope, event) => {
          const ui = getVocabUi(scope)
          ui.page = Math.max(1, (Number(ui.page) || 1) - 1)
          return { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) }
        },
        'vocab-next-page': (scope, event) => {
          const ui = getVocabUi(scope)
          const info = store.queryVocab({
            query: ui.searchQuery,
            filter: ui.searchFilter,
            page: ui.page,
            pageSize: 20,
          })
          ui.page = Math.min(info.totalPages, (Number(ui.page) || 1) + 1)
          return { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) }
        },
        'focus-word': (scope, event) => {
          const word = String(event?.value?.word || '').trim()
          if (!word) return undefined
          const ui = getVocabUi(scope)
          ui.currentWord = word
          ui.revealed = false
          ui.cardShownAtMs = Date.now()
          return { type: 'refresh', id: 'anki-vocab' }
        },
        'save-anki-path': (scope, event) => {
          const en = isEnglish(event?.locale)
          const pathVal = String(event?.value?.values?.['data.ankiPathForm.path'] || '').trim()
          store.updateSettings({ anki_custom_path: pathVal })
          const ui = getVocabUi(scope)
          ui.ankiHint = ''
          return withToast(
            'anki-vocab',
            [{ type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) }],
            en
              ? pathVal
                ? 'Saved custom Anki path'
                : 'Cleared custom Anki path'
              : pathVal
                ? '已记住自定义扫盘路径'
                : '已恢复默认扫盘路径',
          )
        },
        'sync-anki': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const saved = store.getAnkiSource()
          if (saved?.path) {
            try {
              const res = syncFromFilePath(saved.path, saved.label, { onlyIfChanged: true })
              ui.ankiHint = ''
              if (!res.changed) return { toast: en ? 'Already up to date' : '已是最新同步状态' }
              const next = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
              ui.currentWord = next?.word || ''
              return [
                { type: 'refresh', id: 'anki-vocab' },
                {
                  type: 'toast',
                  text: en
                    ? `Synced! New limit: ${res.analysis.decision.recommended_limit}`
                    : `同步完成：明日新词上限 ${res.analysis.decision.recommended_limit}`,
                },
              ]
            } catch {
              // Saved path moved or got blocked; re-run discovery below.
            }
          }

          const discovered = discoverAnkiFile(effectiveScanConfig())
          if (discovered.found) {
            try {
              const res = syncFromFilePath(discovered.path, discovered.name, { onlyIfChanged: false })
              ui.ankiHint = ''
              const next = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
              ui.currentWord = next?.word || ''
              return [
                { type: 'refresh', id: 'anki-vocab' },
                {
                  type: 'toast',
                  text: en
                    ? `Linked! New limit: ${res.analysis.decision.recommended_limit}`
                    : shortText(`已直连 ${discovered.name}：新词上限 ${res.analysis.decision.recommended_limit}`, 40),
                },
              ]
            } catch (err) {
              ui.ankiHint = en
                ? 'Found an Anki file but could not parse it. Try exporting a .colpkg without media.'
                : `扫到了文件但没读开：${shortText(err?.message || '请导出不含媒体的 .colpkg', 48)}`
              return [
                { type: 'refresh', id: 'anki-vocab' },
                { type: 'toast', text: en ? 'Could not parse Anki file' : '扫到了文件，但没能解析成功' },
              ]
            }
          }

          if (discovered.reason === 'storage_not_mounted') {
            ui.ankiHint = en
              ? 'Phone storage is not mounted yet. Turn on "Access phone files" in DSH Go settings, restart the engine, and tap Connect AnkiDroid again.'
              : '还没开手机存储权限。去 DSH Go 设置打开「访问手机文件」并重启引擎，再点一次「一键连 AnkiDroid」。'
            return [
              { type: 'refresh', id: 'anki-vocab' },
              { type: 'toast', text: en ? 'Enable phone file access first' : '请先在设置打开「访问手机文件」' },
            ]
          }
          if (discovered.reason === 'android_data_restricted') {
            ui.ankiHint = en
              ? 'Storage is mounted, but Android restricts AnkiDroid’s private Android/data folder. Export a .colpkg to Download once (or use /sdcard/AnkiDroid), then tap Connect again.'
              : '已连上手机存储，但系统隔离了新版 AnkiDroid 私有目录。在 AnkiDroid 导出一次合集包到下载目录（或改存 /sdcard/AnkiDroid），再点这里就能自动直连。'
            return [
              { type: 'refresh', id: 'anki-vocab' },
              { type: 'toast', text: en ? 'System blocks Android/data folder' : '系统隔离了私有目录，请看下方提示' },
            ]
          }
          ui.ankiHint = en
            ? 'No AnkiDroid database or backup found in storage yet. Export a .colpkg to Download and tap Connect again, or tap Import file below.'
            : '手机存储里还没找到 AnkiDroid 牌库或备份。导出一次 .colpkg 到下载目录后点这里即可自动识别，或点下面「导入词表/备份」。'
          return [
            { type: 'refresh', id: 'anki-vocab' },
            { type: 'toast', text: en ? 'No Anki backup found in storage' : '还没找到 Anki 备份，请看下方提示' },
          ]
        },
        'pick-anki': () => ({ type: 'pickFile', action: 'anki-selected', maxFiles: 1 }),
        'anki-selected': (scope, event) => {
          const en = isEnglish(event?.locale)
          const selection = event?.value
          if (!selection || selection.status === 'cancelled') return undefined
          if (selection.status === 'error' || !selection.files?.length) {
            return { toast: en ? 'Could not read the selected file' : '没能读取所选文件，请重试' }
          }
          const ui = getVocabUi(scope)
          const wasEmpty = isVocabEmpty(store)
          const file = selection.files[0]
          const bytes = sctx.dshGo.readPickedFile(file.handle)
          const lowerName = String(file.name || '').toLowerCase()
          try {
            if (lowerName.endsWith('.json')) {
              const parsed = JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''))
              const res = store.importFullBackup(parsed)
              const next = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
              ui.currentWord = next?.word || ''
              ui.revealed = false
              ui.ankiHint = ''
              return [
                { type: 'refresh', id: 'anki-vocab' },
                { type: 'refresh', id: 'study-memory' },
                {
                  type: 'toast',
                  text: en
                    ? shortText(`Restored +${res.words}w +${res.mistakes}e +${res.records}n`, 40)
                    : shortText(`已恢复：+${res.words}词 +${res.mistakes}错因 +${res.records}记录`, 40),
                },
              ]
            }
            if (lowerName.endsWith('.tsv') || lowerName.endsWith('.csv') || lowerName.endsWith('.txt')) {
              const parsed = parseVocabDelimited(bytes, { maxWords: MAX_VOCAB_LIST_LIMIT })
              if (parsed.length === 0) return { toast: en ? 'No words found in file' : '文件里没读到词条' }
              const { imported } = store.importWordPack('import', parsed)
              const next = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
              ui.currentWord = next?.word || ''
              ui.revealed = false
              ui.ankiHint = ''
              return [
                wasEmpty
                  ? { type: 'refresh', id: 'anki-vocab' }
                  : { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) },
                {
                  type: 'toast',
                  text: en ? `Imported ${imported} new (${parsed.length} read)` : `新导入 ${imported} 词（共识别 ${parsed.length}）`,
                },
              ]
            }
            const { sqliteBytes } = extractSqliteFromArchive(bytes)
            const analysis = analyzeAnkiCollection(sqliteBytes, {
              config: buildAnkiAdaptiveConfig(),
            })
            applyAnkiAnalysisToStore(store, analysis, file.name || 'Anki backup')
            const next = store.getFlashcardQueue({ preferredWord: ui.currentWord, locale: event?.locale }).current
            ui.currentWord = next?.word || ''
            ui.revealed = false
            ui.ankiHint = ''
            return [
              { type: 'refresh', id: 'anki-vocab' },
              {
                type: 'toast',
                text: en
                  ? `Done! New limit: ${analysis.decision.recommended_limit}`
                  : `分析完成：明天建议新词上限 ${analysis.decision.recommended_limit} 个`,
              },
            ]
          } catch (err) {
            return { toast: shortText(String(err?.message || (en ? 'Import failed' : '导入失败')), 40) }
          }
        },
        'export-tsv-file': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const { words } = store.listVocab({ limit: MAX_VOCAB_LIST_LIMIT })
          if (words.length === 0) return { toast: en ? 'Deck is empty' : '词本还是空的' }
          const out = exportAnkiTsvToDownload(words, tsvExportDirs ? { targetDirs: tsvExportDirs } : undefined)
          if (out.ok) {
            return {
              toast: en
                ? shortText(`Saved ${out.count} words to Download`, 40)
                : shortText(`已导出 ${out.count} 词到下载目录`, 40),
            }
          }
          return [
            { type: 'copy', text: out.tsv },
            {
              type: 'toast',
              text: en
                ? 'Storage off; copied TSV to clipboard'
                : '未开文件权限，已改复制到剪贴板',
            },
          ]
        },
        'toggle-flag': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const word = String(event?.value?.word || '').trim()
          if (!word) return undefined
          const current = store.listVocab({ limit: MAX_VOCAB_LIST_LIMIT }).words.find((w) => w.word.toLowerCase() === word.toLowerCase())
          const nextFlag = current ? !current.flagged : true
          store.flagWord(word, nextFlag)
          return withToast(
            'anki-vocab',
            [{ type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) }],
            en
              ? nextFlag
                ? `Flagged ${word}`
                : `Unflagged ${word}`
              : nextFlag
                ? `已标红旗：${word}`
                : `已取消红旗：${word}`,
          )
        },
        'rewrite-flags': (scope, event) => ({
          pending: { label: isEnglish(event?.locale) ? 'Rewriting…' : '正在重写助记…', timeoutMs: 60_000 },
          result: async (signal) => {
            const en = isEnglish(event?.locale)
            const ui = getVocabUi(scope)
            const res = await rewriteFlaggedMnemonics(store, ctx, { signal })
            if (res.status === 'updated') {
              return [
                { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) },
                {
                  type: 'toast',
                  text: shortText(en ? `Updated ${res.updated} hook(s)` : `已重写 ${res.updated} 个红旗词助记`, 40),
                },
              ]
            }
            return { toast: shortText(res.reason || (en ? 'Nothing to rewrite' : '没有需要重写的红旗词'), 40) }
          },
        }),
        'story-quiz': (_scope, event) => ({
          insert: buildStoryQuizPrompt(store, event?.locale),
        }),
        'open-settings-panel': () => ({ type: 'open', page: 'panel:study-memory' }),
        'copy-tsv': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const { words } = store.listVocab({ limit: MAX_VOCAB_LIST_LIMIT })
          if (words.length === 0) return { toast: en ? 'Deck is empty' : '词本还是空的' }
          const rawTsv = exportAnkiUpdateTsv(words)
          const clipped = clipByLines(rawTsv, MAX_COPY_CHARS, '')
          return [
            { type: 'copy', text: clipped.text },
            {
              type: 'toast',
              text: clipped.truncated
                ? en
                  ? 'Copied partial TSV (use Export file)'
                  : '已复制部分 TSV，完整请点导出文件'
                : en
                  ? `Copied ${words.length} words TSV`
                  : `已复制 ${words.length} 词 TSV，可导入 Anki`,
            },
          ]
        },
      },
    })
  })
}
