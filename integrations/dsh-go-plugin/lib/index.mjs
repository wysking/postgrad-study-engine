/**
 * dsh-go-study (学习搭子 · 背单词 / 错题本 / Anki)
 *
 * Host entry for DeepSeek Harness & DSH Go.
 * Only `tools` is in top-level `inject`; `systemPrompt`, `commands`, and `dshGo`
 * are injected optionally so the plugin starts cleanly on every host.
 */
import { statSync } from 'node:fs'
import {
  analyzeAnkiCollection,
  discoverAnkiFile,
  exportAnkiUpdateTsv,
  extractSqliteFromArchive,
  parseVocabDelimited,
  readAnkiFileSnapshot,
} from './anki.mjs'
import { buildStudyPromptBlock, DEFAULT_PROMPT_BUDGET } from './prompt.mjs'
import {
  consolidateMemory,
  createAutoArchiver,
  createAutoReviewer,
  extractMistakeFromDialogue,
  extractRecentDialogue,
  rewriteFlaggedMnemonics,
  rewriteSingleMnemonic,
} from './reviewer.mjs'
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
      again_rate_3d: analysis.decision.eff_again_rate,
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

function handleSlashCommand(store, rawInput) {
  const input = String(rawInput || '').trim()
  if (!input || input === 'status') {
    const s = store.getStats()
    return [
      '学习搭子当前状态：',
      `- 词本：${s.vocabCount} 词（标红旗 ${s.flaggedWords} 词）`,
      `- 待改错因：${s.activeMistakes} 条（已改掉 ${s.resolvedMistakes} 条）`,
      `- 学习记录：${s.records} 条（待整理 ${s.pendingReview} 条）`,
      s.recommendedNewLimit !== null ? `- Anki 明日建议新词上限：${s.recommendedNewLimit} 个` : '',
      '快捷用法：/study add <词条> <释义> ｜ /study export',
    ]
      .filter(Boolean)
      .join('\n')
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
  return '可用指令：/study ｜ /study add <词条> <释义> ｜ /study export'
}

export function apply(ctx, options = {}) {
  const store = createStudyStore(options.storeRoot ? { rootDir: options.storeRoot } : {})
  const autoEnabled = () => options.autoConsolidate !== false
  const promptBudget = Number(options.promptBudgetChars) || DEFAULT_PROMPT_BUDGET
  const ankiMinutes = Number(options.ankiTargetMinutes) || 10
  const ankiDeck = typeof options.ankiTargetDeck === 'string' ? options.ankiTargetDeck : ''
  const ankiScanConfig = options.ankiScanConfig || undefined

  // Per-session UI state for the flashcard deck (in-memory, light).
  const vocabUiStates = new Map()
  const getVocabUi = (scope) => {
    const key = scope?.sessionId || '_default'
    let state = vocabUiStates.get(key)
    if (!state) {
      state = { currentWord: '', revealed: false, selectedPack: 'cet', ankiHint: '' }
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
      config: { target_minutes_per_day: ankiMinutes, target_deck: ankiDeck },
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
      // Quietly skip auto-sync if the file moved or permission changed.
      return false
    }
  }

  // 1. Register the 3 core tools + read-only tool cards.
  registerStudyTools(ctx, store)

  // 2. Idle & cross-day memory consolidation + automatic per-turn archiving.
  const autoReviewer = createAutoReviewer(store, ctx, autoEnabled, {
    idleDelayMs: options.idleDelayMs,
    minPending: options.minPendingForIdle,
  })
  const autoArchiver = createAutoArchiver(store, ctx, () => options.autoArchive !== false, {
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

  // 3. Optional system-prompt memory block.
  ctx.inject(['systemPrompt'], (sctx) => {
    const sp = sctx.get('systemPrompt')
    const entry = {
      name: 'dsh-go-study:memory',
      interpolate: false,
      order: 280,
      text: () => buildStudyPromptBlock(store, promptBudget),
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
      description: '查看学习记忆、快速加词或导出档案摘要',
      input: { hint: 'add <词条> <释义> | export' },
      handler: async (invocation) => ({
        kind: 'message',
        text: handleSlashCommand(store, invocation?.rawInput),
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

    sctx.dshGo.strip('study-status', (_scope, emit, caps) =>
      watch(() => emit(buildStripData(store.getStats(), caps?.locale))),
    )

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
          const extracted = await extractMistakeFromDialogue(dialogue.turns, ctx, { signal })
          const { mistake, bumped } = store.addOrBumpMistake({
            title: extracted.title,
            detail: extracted.detail,
            subject: extracted.subject,
          })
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
          const toastText = en
            ? shortText(bumped ? `Logged (${mistake.count}x): ${mistake.title}` : `Logged: ${mistake.title}`, 40)
            : shortText(bumped ? `再记错因(${mistake.count}次)：${mistake.title}` : `已记下错因：${mistake.title}`, 40)
          return [
            { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale) },
            { type: 'toast', text: toastText },
          ]
        },
      }
    })

    // Message long-press actions (0-token instant local save).
    sctx.dshGo.on('remember-reply', (scope, event) => {
      const en = isEnglish(event?.locale)
      const snippet = clipMessageSnippet(scope?.message).slice(0, 1200)
      if (!snippet) {
        return { toast: en ? 'No message text to save' : '没有可保存的文字内容' }
      }
      store.addRecord({ summary: snippet, source_ref: 'chat-message' }, { dedupeByHash: true })
      return { toast: en ? 'Saved to study memory' : '已记住这段学习内容' }
    })

    sctx.dshGo.on('save-mistake', (scope, event) => {
      const en = isEnglish(event?.locale)
      const snippet = clipMessageSnippet(scope?.message)
      if (!snippet) {
        return { toast: en ? 'No message text to save' : '没有可保存的文字内容' }
      }
      const title = firstLineTitle(snippet, en ? 'Mistake note' : '待梳理错因')
      const { mistake, bumped } = store.addOrBumpMistake({
        title,
        detail: snippet.slice(0, 400),
      })
      return {
        toast: en
          ? bumped
            ? `Logged again (${mistake.count}x)`
            : 'Saved to mistake book'
          : bumped
            ? `已累加错因（${mistake.count} 次）`
            : '已记入错因本',
      }
    })

    // Panel 1: Study memory & inline mistake form.
    sctx.dshGo.panel('study-memory', {
      view: (scope, caps) => memoryPanelView(store, scope, caps),
      data: (_scope, emit, caps) => watch(() => emit(memoryPanelData(store, caps?.locale))),
      actions: {
        'archive-now': (scope, event) => {
          const en = isEnglish(event?.locale)
          let session
          try {
            session = ctx.get('sessions')?.get?.(scope?.sessionId)
          } catch {
            session = undefined
          }
          if (!session || typeof session.snapshotEvents !== 'function') {
            return { toast: en ? 'Chat once first, then it saves automatically' : '先在聊天里做道题，聊完会自动记进来' }
          }
          const events = session.snapshotEvents()
          const dialogue = extractRecentDialogue(events, 8)
          if (!dialogue.hasSubstantiveChat) {
            return { toast: en ? 'No practice chat yet in this session' : '当前对话还没做题，聊完会自动归档' }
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
                    : '已自动归档这次学习内容'
                return [
                  { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale) },
                  { type: 'toast', text: countText },
                ]
              }
              if (res.status === 'irrelevant') {
                return { toast: en ? 'No study items found in this chat' : '这段对话像日常闲聊，没记进错因本' }
              }
              if (res.status === 'no_model') {
                return { toast: en ? 'No default model configured yet' : '还没配默认模型，暂时无法自动提炼' }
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
          if (!title) {
            return { toast: en ? 'Enter a mistake cause first' : '先写一句错因再保存' }
          }
          const { mistake, bumped } = store.addOrBumpMistake({ title, subject, detail })
          return [
            { type: 'refresh', id: 'study-memory' },
            {
              type: 'toast',
              text: en
                ? shortText(bumped ? `Logged (${mistake.count}x)` : `Saved: ${mistake.title}`, 40)
                : shortText(bumped ? `已累加（${mistake.count} 次）：${mistake.title}` : `已记下：${mistake.title}`, 40),
            },
          ]
        },
        consolidate: (_scope, event) => ({
          pending: { label: isEnglish(event?.locale) ? 'Refreshing…' : '正在整理记忆…', timeoutMs: 60_000 },
          result: async (signal) => {
            const en = isEnglish(event?.locale)
            const res = await consolidateMemory(store, ctx, { signal, force: true })
            if (res.status === 'updated') {
              return [
                { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale) },
                { type: 'toast', text: en ? `Updated (${res.processed} notes)` : `已更新画像（整理 ${res.processed} 条）` },
              ]
            }
            return { toast: res.reason || (en ? 'Nothing new to refresh' : '暂时没有新内容') }
          },
        }),
        'copy-summary': (_scope, event) => [
          { type: 'copy', text: store.exportMarkdownSummary() },
          { type: 'toast', text: isEnglish(event?.locale) ? 'Copied memory summary' : '已复制学习记忆摘要' },
        ],
        'practice-mistake': (_scope, event) => {
          const title = String(event?.value?.title || '').trim()
          const en = isEnglish(event?.locale)
          return {
            insert: en
              ? `Give me 1 practice question targeting my recurring mistake: "${title}". Wait for my answer before explaining.`
              : `针对我常犯的错因「${title}」，出 1 道同类练习题考考我。先别给答案，等我做完再帮我查错。`,
          }
        },
        'resolve-mistake': (_scope, event) => {
          const id = String(event?.value?.id || '')
          const en = isEnglish(event?.locale)
          const updated = id ? store.resolveMistake(id, true) : null
          if (!updated) return { toast: en ? 'Mistake not found' : '未找到这条错因' }
          return [
            { type: 'refresh', id: 'study-memory' },
            { type: 'toast', text: en ? 'Marked fixed' : '已标为改掉，继续保持' },
          ]
        },
        'delete-latest': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const latest = store.listRecords({ limit: 1 })[0]
          if (!latest) return { toast: en ? 'No notes to undo' : '没有可撤回的记录' }
          store.deleteRecord(latest.record_id)
          const update = isMemoryEmpty(store)
            ? { type: 'refresh', id: 'study-memory' }
            : { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale) }
          return [
            update,
            { type: 'toast', text: en ? 'Removed latest note' : '已撤回最新一条记录' },
          ]
        },
      },
    })

    // Panel 2: Zero-token flashcard deck, built-in word packs & AnkiDroid auto-sync.
    sctx.dshGo.panel('anki-vocab', {
      view: (scope, caps) => {
        maybeAutoSyncAnki()
        const ui = getVocabUi(scope)
        const queueInfo = store.getFlashcardQueue({ preferredWord: ui.currentWord })
        ui.currentWord = queueInfo.current?.word || ''
        return vocabPanelView(store, scope, caps, ui)
      },
      data: (scope, emit, caps) => {
        maybeAutoSyncAnki()
        return watch(() => {
          const ui = getVocabUi(scope)
          const queueInfo = store.getFlashcardQueue({ preferredWord: ui.currentWord })
          ui.currentWord = queueInfo.current?.word || ''
          emit(vocabPanelData(store, caps?.locale, ui))
        })
      },
      actions: {
        'load-pack': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const packId = String(event?.value?.values?.['data.packForm.pack'] || ui.selectedPack || 'cet').trim()
          const pack = getWordPack(packId)
          if (!pack) {
            return { toast: en ? 'Pick a word pack first' : '先选一套词包' }
          }
          ui.selectedPack = pack.id
          const { imported, skipped } = store.importWordPack(pack.id, pack.words)
          const queueInfo = store.getFlashcardQueue()
          ui.currentWord = queueInfo.current?.word || ''
          ui.revealed = false
          const packLabel = en ? pack.label.en : pack.label.zh
          const toastText = en
            ? `Added ${imported} words from ${packLabel}`
            : imported > 0
              ? `已导入「${packLabel}」${imported} 词，开背吧`
              : `「${packLabel}」已在词本中（跳过 ${skipped} 词）`
          return [
            { type: 'refresh', id: 'anki-vocab' },
            { type: 'toast', text: shortText(toastText, 40) },
          ]
        },
        'add-word': (scope, event) => {
          const en = isEnglish(event?.locale)
          const values = event?.value?.values || {}
          const word = String(values['data.addWordForm.word'] || '').trim()
          const meaning = String(values['data.addWordForm.meaning'] || '').trim()
          const mnemonic = String(values['data.addWordForm.mnemonic'] || '').trim()
          if (!word) {
            return { toast: en ? 'Enter a word or term first' : '先填上词条再保存' }
          }
          const { word: entry, created } = store.upsertWord({ word, meaning, mnemonic, source: 'manual' })
          const ui = getVocabUi(scope)
          ui.currentWord = entry.word
          ui.revealed = false
          return [
            { type: 'refresh', id: 'anki-vocab' },
            {
              type: 'toast',
              text: en
                ? shortText(created ? `Added: ${entry.word}` : `Updated: ${entry.word}`, 40)
                : shortText(created ? `已加入词本：${entry.word}` : `已更新：${entry.word}`, 40),
            },
          ]
        },
        'reveal-card': (scope) => {
          const ui = getVocabUi(scope)
          ui.revealed = true
          return { type: 'refresh', id: 'anki-vocab' }
        },
        'card-know': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord }).current
          if (!current) return { toast: en ? 'No words yet' : '词本还是空的' }
          store.reviewWord(current.word, 'know')
          const next = store.getFlashcardQueue({ excludeWord: current.word }).current
          ui.currentWord = next?.word || ''
          ui.revealed = false
          return [
            { type: 'refresh', id: 'anki-vocab' },
            { type: 'toast', text: en ? 'Marked familiar' : '已记熟练，下一张' },
          ]
        },
        'card-forgot': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord }).current
          if (!current) return { toast: en ? 'No words yet' : '词本还是空的' }
          store.reviewWord(current.word, 'forgot')
          const next = store.getFlashcardQueue({ excludeWord: current.word }).current
          ui.currentWord = next?.word || ''
          ui.revealed = false
          return [
            { type: 'refresh', id: 'anki-vocab' },
            { type: 'toast', text: en ? 'Re-queued for review' : '遗忘 +1，稍后重背' },
          ]
        },
        'card-flag-rewrite': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const current = store.getFlashcardQueue({ preferredWord: ui.currentWord }).current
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
        'focus-word': (scope, event) => {
          const word = String(event?.value?.word || '').trim()
          if (!word) return undefined
          const ui = getVocabUi(scope)
          ui.currentWord = word
          ui.revealed = false
          return { type: 'refresh', id: 'anki-vocab' }
        },
        'sync-anki': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const saved = store.getAnkiSource()
          if (saved?.path) {
            try {
              const res = syncFromFilePath(saved.path, saved.label, { onlyIfChanged: true })
              ui.ankiHint = ''
              if (!res.changed) {
                return { toast: en ? 'Already up to date' : '已是最新同步状态' }
              }
              const next = store.getFlashcardQueue({ preferredWord: ui.currentWord }).current
              ui.currentWord = next?.word || ''
              return [
                { type: 'refresh', id: 'anki-vocab' },
                {
                  type: 'toast',
                  text: en
                    ? `Synced! New limit: ${res.analysis.decision.recommended_limit}`
                    : `同步完成：建议明日新词上限 ${res.analysis.decision.recommended_limit} 个`,
                },
              ]
            } catch {
              // Saved path disappeared or got blocked; re-run discovery below.
            }
          }

          const discovered = discoverAnkiFile(ankiScanConfig)
          if (discovered.found) {
            try {
              const res = syncFromFilePath(discovered.path, discovered.name, { onlyIfChanged: false })
              ui.ankiHint = ''
              const next = store.getFlashcardQueue({ preferredWord: ui.currentWord }).current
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
            ? 'No AnkiDroid database or backup found in storage yet. Export a .colpkg to Download and tap Connect again, or tap Pick file below.'
            : '手机存储里还没找到 AnkiDroid 牌库或备份。导出一次 .colpkg 到下载目录后点这里即可自动识别，或点下面「手动选文件」。'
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
            if (lowerName.endsWith('.tsv') || lowerName.endsWith('.csv') || lowerName.endsWith('.txt')) {
              const parsed = parseVocabDelimited(bytes)
              if (parsed.length === 0) {
                return { toast: en ? 'No words found in file' : '文件里没读到词条' }
              }
              for (const item of parsed) store.upsertWord(item)
              const next = store.getFlashcardQueue({ preferredWord: ui.currentWord }).current
              ui.currentWord = next?.word || ''
              ui.revealed = false
              ui.ankiHint = ''
              return [
                wasEmpty
                  ? { type: 'refresh', id: 'anki-vocab' }
                  : { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) },
                { type: 'toast', text: en ? `Imported ${parsed.length} words` : `已导入 ${parsed.length} 个词条` },
              ]
            }
            const { sqliteBytes } = extractSqliteFromArchive(bytes)
            const analysis = analyzeAnkiCollection(sqliteBytes, {
              config: { target_minutes_per_day: ankiMinutes, target_deck: ankiDeck },
            })
            applyAnkiAnalysisToStore(store, analysis, file.name || 'Anki backup')
            const next = store.getFlashcardQueue({ preferredWord: ui.currentWord }).current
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
        'toggle-flag': (scope, event) => {
          const en = isEnglish(event?.locale)
          const ui = getVocabUi(scope)
          const word = String(event?.value?.word || '').trim()
          if (!word) return undefined
          const current = store.listVocab({ limit: 500 }).words.find((w) => w.word.toLowerCase() === word.toLowerCase())
          const nextFlag = current ? !current.flagged : true
          store.flagWord(word, nextFlag)
          return [
            { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale, ui) },
            {
              type: 'toast',
              text: en
                ? nextFlag
                  ? `Flagged ${word}`
                  : `Unflagged ${word}`
                : nextFlag
                  ? `已标红旗：${word}`
                  : `已取消红旗：${word}`,
            },
          ]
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
                  text: en ? `Updated ${res.updated} hook(s)` : `已重写 ${res.updated} 个红旗词助记`,
                },
              ]
            }
            return { toast: shortText(res.reason || (en ? 'Nothing to rewrite' : '没有需要重写的红旗词'), 40) }
          },
        }),
        'story-quiz': (_scope, event) => ({
          insert: buildStoryQuizPrompt(store, event?.locale),
        }),
        'copy-tsv': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const { words } = store.listVocab({ limit: 200 })
          if (words.length === 0) {
            return { toast: en ? 'Deck is empty' : '词本还是空的' }
          }
          return [
            { type: 'copy', text: exportAnkiUpdateTsv(words) },
            {
              type: 'toast',
              text: en
                ? `Copied ${words.length} words TSV`
                : `已复制 ${words.length} 词 TSV，可导入 AnkiDroid`,
            },
          ]
        },
      },
    })
  })
}
