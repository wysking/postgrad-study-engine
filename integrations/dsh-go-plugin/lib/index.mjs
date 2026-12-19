/**
 * dsh-go-study (学习搭子 · 背单词/错题本/Anki)
 *
 * Host entry for DeepSeek Harness & DSH Go.
 * Only `tools` is in top-level `inject`; `systemPrompt`, `commands`, and `dshGo`
 * are injected optionally so the plugin starts cleanly on every host.
 */
import { analyzeAnkiCollection, exportAnkiUpdateTsv, extractSqliteFromArchive, parseVocabDelimited } from './anki.mjs'
import { buildStudyPromptBlock, DEFAULT_PROMPT_BUDGET } from './prompt.mjs'
import { consolidateMemory, createAutoReviewer, rewriteFlaggedMnemonics } from './reviewer.mjs'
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

export const name = 'dsh-go-study'
export const inject = ['tools']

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
      ? 'My vocab notebook is empty. Give me 5 high-frequency exam words to start and save them.'
      : '我生词本还是空的，先给我挑 5 个高频考研英语词并帮我存进生词本吧。'
  }
  const wordList = picked.map((w) => (w.meaning ? `${w.word}（${w.meaning.slice(0, 24)}）` : w.word)).join('、')
  return en
    ? `Use these tricky words in one short funny paragraph, then quiz me on 2 of them with a dsh-ui quiz card: ${wordList}`
    : `帮我用这几个总忘的单词编一个好笑的短语境故事（标注中文意思），最后出一道选择题考考我：${wordList}`
}

function handleSlashCommand(store, rawInput) {
  const input = String(rawInput || '').trim()
  if (!input || input === 'status') {
    const s = store.getStats()
    return [
      `学习搭子当前状态：`,
      `- 学习记录：${s.records} 条（待整理进画像：${s.pendingReview} 条）`,
      `- 待改错因：${s.activeMistakes} 条（已改掉：${s.resolvedMistakes} 条）`,
      `- 生词本：${s.vocabCount} 词（标红旗：${s.flaggedWords} 词）`,
      s.recommendedNewLimit !== null ? `- Anki 明日建议新词上限：${s.recommendedNewLimit} 个` : '',
      '快捷用法：/study add <单词> <释义> ｜ /study export',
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
    if (!word) return '格式：/study add <单词> <释义>'
    store.upsertWord({ word, meaning, source: 'command' })
    return `已把「${word}」${meaning ? `（${meaning}）` : ''}放进生词本。`
  }
  return '可用指令：/study ｜ /study add <单词> <释义> ｜ /study export'
}

export function apply(ctx, options = {}) {
  const store = createStudyStore(options.storeRoot ? { rootDir: options.storeRoot } : {})
  const autoEnabled = () => options.autoConsolidate !== false
  const promptBudget = Number(options.promptBudgetChars) || DEFAULT_PROMPT_BUDGET
  const ankiMinutes = Number(options.ankiTargetMinutes) || 10
  const ankiDeck = typeof options.ankiTargetDeck === 'string' ? options.ankiTargetDeck : ''

  // 1. Register the 3 core tools + defensive read-only tool cards.
  registerStudyTools(ctx, store)

  // 2. Idle & cross-day memory consolidation (no cron/daemon required).
  const autoReviewer = createAutoReviewer(store, ctx, autoEnabled, {
    idleDelayMs: options.idleDelayMs,
    minPending: options.minPendingForIdle,
  })
  ctx.effect(() => () => autoReviewer.dispose())
  ctx.on('session/event', () => autoReviewer.notifyActivity())

  // 3. Optional system-prompt memory block (works on DSH Web, CLI, and DSH Go).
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
      description: '查看学习记忆、快速收生词或导出档案摘要',
      input: { hint: 'add <单词> <释义> | export' },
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

    sctx.dshGo.on('quiz-vocab', (_scope, event) => ({
      insert: buildStoryQuizPrompt(store, event?.locale),
    }))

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
            : 'Saved to recurring errors'
          : bumped
            ? `已累加错因（${mistake.count} 次）`
            : '已记入常犯错因本',
      }
    })

    sctx.dshGo.panel('study-memory', {
      view: (scope, caps) => memoryPanelView(store, scope, caps),
      data: (_scope, emit, caps) => watch(() => emit(memoryPanelData(store, caps?.locale))),
      actions: {
        'start-chat': (_scope, event) => ({
          insert: isEnglish(event?.locale)
            ? 'Give me one quick practice question to try out Study Buddy, and remember what happens.'
            : '先给我出一道小练习题试试「学习搭子」，做完帮我揪错因并记住进度。',
        }),
        consolidate: (_scope, event) => ({
          pending: { label: isEnglish(event?.locale) ? 'Consolidating…' : '正在整理记忆…', timeoutMs: 60_000 },
          result: async (signal) => {
            const en = isEnglish(event?.locale)
            const res = await consolidateMemory(store, ctx, { signal, force: true })
            if (res.status === 'updated') {
              return [
                { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale) },
                { type: 'toast', text: en ? `Updated (${res.processed} notes)` : `已更新画像（整理 ${res.processed} 条）` },
              ]
            }
            return { toast: res.reason || (en ? 'Nothing new to consolidate' : '暂时没有新内容') }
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
              ? `Give me 1 targeted practice question to test my recurring mistake: "${title}". Wait for my answer before explaining.`
              : `针对我常犯的错因「${title}」，出 1 道同类练习题考考我。先别给答案，等我做完再帮我查错。`,
          }
        },
        'resolve-mistake': (_scope, event) => {
          const id = String(event?.value?.id || '')
          const en = isEnglish(event?.locale)
          const updated = id ? store.resolveMistake(id, true) : null
          if (!updated) return { toast: en ? 'Error item not found' : '未找到这条错因' }
          return [
            { type: 'patch', id: 'study-memory', data: memoryPanelData(store, event?.locale) },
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

    sctx.dshGo.panel('anki-vocab', {
      view: (scope, caps) => vocabPanelView(store, scope, caps),
      data: (_scope, emit, caps) => watch(() => emit(vocabPanelData(store, caps?.locale))),
      actions: {
        'pick-anki': () => ({ type: 'pickFile', action: 'anki-selected', maxFiles: 1 }),
        'anki-selected': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const selection = event?.value
          if (!selection || selection.status === 'cancelled') return undefined
          if (selection.status === 'error' || !selection.files?.length) {
            return { toast: en ? 'Could not read the selected file' : '未能读取所选文件，请重试' }
          }
          const wasEmpty = isVocabEmpty(store)
          const file = selection.files[0]
          const bytes = sctx.dshGo.readPickedFile(file.handle)
          const lowerName = String(file.name || '').toLowerCase()
          try {
            if (lowerName.endsWith('.tsv') || lowerName.endsWith('.csv') || lowerName.endsWith('.txt')) {
              const parsed = parseVocabDelimited(bytes)
              if (parsed.length === 0) {
                return { toast: en ? 'No words found in file' : '文件里没读到有效单词' }
              }
              for (const item of parsed) store.upsertWord(item)
              return [
                wasEmpty
                  ? { type: 'refresh', id: 'anki-vocab' }
                  : { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale) },
                { type: 'toast', text: en ? `Imported ${parsed.length} words` : `已导入 ${parsed.length} 个单词` },
              ]
            }
            const { sqliteBytes } = extractSqliteFromArchive(bytes)
            const analysis = analyzeAnkiCollection(sqliteBytes, {
              config: {
                target_minutes_per_day: ankiMinutes,
                target_deck: ankiDeck,
              },
            })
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
                subject_label: 'english',
                topic: 'Anki 词汇复习同步',
                source_ref: 'AnkiDroid backup (read-only)',
              },
              { dedupeByHash: true },
            )
            return [
              wasEmpty
                ? { type: 'refresh', id: 'anki-vocab' }
                : { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale) },
              {
                type: 'toast',
                text: en
                  ? `Done! Suggested new limit: ${analysis.decision.recommended_limit}`
                  : `分析完成：明天建议新词上限 ${analysis.decision.recommended_limit} 个`,
              },
            ]
          } catch (err) {
            return { toast: String(err?.message || (en ? 'Import failed' : '导入失败')).slice(0, 80) }
          }
        },
        'toggle-flag': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const word = String(event?.value?.word || '').trim()
          if (!word) return undefined
          const current = store.listVocab({ limit: 500 }).words.find((w) => w.word.toLowerCase() === word.toLowerCase())
          const nextFlag = current ? !current.flagged : true
          store.flagWord(word, nextFlag)
          return [
            { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale) },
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
        'rewrite-flags': (_scope, event) => ({
          pending: { label: isEnglish(event?.locale) ? 'Rewriting…' : '正在重写助记…', timeoutMs: 60_000 },
          result: async (signal) => {
            const en = isEnglish(event?.locale)
            const res = await rewriteFlaggedMnemonics(store, ctx, { signal })
            if (res.status === 'updated') {
              return [
                { type: 'patch', id: 'anki-vocab', data: vocabPanelData(store, event?.locale) },
                {
                  type: 'toast',
                  text: en ? `Updated ${res.updated} mnemonic(s)` : `已重写 ${res.updated} 个红旗词助记`,
                },
              ]
            }
            return { toast: res.reason || (en ? 'Nothing to rewrite' : '没有需要重写的红旗词') }
          },
        }),
        'story-quiz': (_scope, event) => ({
          insert: buildStoryQuizPrompt(store, event?.locale),
        }),
        'copy-tsv': (_scope, event) => {
          const en = isEnglish(event?.locale)
          const { words } = store.listVocab({ limit: 200 })
          if (words.length === 0) {
            return { toast: en ? 'Vocab notebook is empty' : '生词本还是空的' }
          }
          return [
            { type: 'copy', text: exportAnkiUpdateTsv(words) },
            {
              type: 'toast',
              text: en
                ? `Copied ${words.length} words TSV`
                : `已复制 ${words.length} 词 TSV，在 AnkiDroid 选按首列更新导入`,
            },
          ]
        },
      },
    })
  })
}
