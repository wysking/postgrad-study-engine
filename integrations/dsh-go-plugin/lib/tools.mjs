/**
 * Three concise, high-leverage DSH tools with plain-language native tool cards:
 * - study_remember: save a compact study note, recurring mistake cause, or vocab word
 * - study_recall: read learner profile, recurring mistakes, recent notes & hard words
 * - study_vocab: list hard/flagged words, toggle red flag, save mnemonic, or export TSV
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { exportAnkiUpdateTsv } from './anki.mjs'
import { toolCard } from './tool-card.mjs'
import { recallToolCard, rememberToolCard, vocabToolCard } from './views.mjs'

function makeRememberTool(store) {
  return defineTool({
    name: 'study_remember',
    host: 'independent',
    description:
      'Save a compact study fact (kind="record"), a recurring mistake cause (kind="mistake"), ' +
      'or a vocabulary word with optional mnemonic (kind="vocab") into local study memory. ' +
      'Never store full chat transcripts or invent unmeasured timing/scores.',
    parameters: {
      kind: {
        type: 'string',
        enum: ['record', 'mistake', 'vocab'],
        required: true,
        description: 'What to save: "record", "mistake", or "vocab".',
      },
      name: {
        type: 'string',
        description: 'For mistake: short error-cause title. For vocab: the word. For record: optional topic.',
      },
      description: {
        type: 'string',
        required: true,
        description:
          'For record: compact factual summary (what happened, hints used, corrections). ' +
          'For mistake: concise explanation of the earliest deviation. ' +
          'For vocab: core meaning.',
      },
      subject: {
        type: 'string',
        description: 'Optional short subject label, e.g. math, english, physics.',
      },
      mnemonic: {
        type: 'string',
        description: 'Optional short Chinese mnemonic when kind="vocab".',
      },
      flagged: {
        type: 'boolean',
        description: 'Optional red-flag state when kind="vocab" (needs mnemonic rewrite).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          kind: { type: 'string', required: true },
          headline: { type: 'string', required: true },
          detail: { type: 'string' },
          message: { type: 'string' },
          id: { type: 'string' },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: [value.headline, value.detail || value.message].filter(Boolean).join('\n') },
      ],
      presentationMeta: toolCard((_args, value) => rememberToolCard(value)),
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => false,
    execute: async (args) => {
      try {
        if (args.kind === 'mistake') {
          const title = String(args.name || '').trim() || String(args.description || '').trim().slice(0, 36)
          const { mistake, bumped } = store.addOrBumpMistake({
            title,
            detail: args.description,
            subject: args.subject || '',
          })
          return {
            ok: true,
            kind: 'mistake',
            id: mistake.id,
            headline: bumped ? `又踩了一次「${mistake.title}」（累计 ${mistake.count} 次）` : `已记下新错因：${mistake.title}`,
            detail: mistake.detail || '之后讲题时会主动提醒你留意这个坑。',
          }
        }
        if (args.kind === 'vocab') {
          const word = String(args.name || '').trim()
          if (!word) {
            return {
              ok: false,
              kind: 'vocab',
              headline: '缺少单词',
              message: '存生词时请在 name 里写上单词本身。',
            }
          }
          const { word: entry, created } = store.upsertWord({
            word,
            meaning: args.description,
            mnemonic: args.mnemonic || '',
            flagged: typeof args.flagged === 'boolean' ? args.flagged : undefined,
            source: 'chat',
          })
          return {
            ok: true,
            kind: 'vocab',
            id: entry.id,
            headline: `${created ? '已收入生词本' : '已更新生词'}：${entry.word}`,
            detail: [entry.meaning, entry.mnemonic ? `助记：${entry.mnemonic}` : ''].filter(Boolean).join(' ｜ '),
          }
        }
        const { record, duplicate } = store.addRecord({
          summary: args.description,
          subject_label: args.subject || undefined,
          topic: args.name || undefined,
        })
        return {
          ok: true,
          kind: 'record',
          id: record.record_id,
          headline: duplicate ? '这条记录之前已经存过了' : `已记住：${record.topic || record.subject_label || '本次学习'}`,
          detail: record.summary.slice(0, 180),
        }
      } catch (err) {
        return {
          ok: false,
          kind: String(args.kind || 'record'),
          headline: '保存失败',
          message: String(err?.message || '未知错误'),
        }
      }
    },
  })
}

function makeRecallTool(store) {
  return defineTool({
    name: 'study_recall',
    host: 'independent',
    description:
      'Read the learner profile, recurring active mistake causes, recent study notes, and hard/flagged vocabulary words. ' +
      'Use when starting a study session, answering "what do I keep getting wrong", or picking review questions.',
    parameters: {
      query: {
        type: 'string',
        description: 'Optional keyword or subject filter.',
      },
      limit: {
        type: 'integer',
        description: 'Max items per section (1-15, default 8).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          stats: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              records: { type: 'integer', required: true },
              activeMistakes: { type: 'integer', required: true },
              vocabCount: { type: 'integer', required: true },
              flaggedWords: { type: 'integer', required: true },
            },
          },
          contextPreview: { type: 'string' },
          mistakes: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                subject: { type: 'string' },
                detail: { type: 'string' },
                count: { type: 'integer', required: true },
              },
            },
          },
          recentNotes: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
          hardWords: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
        },
      },
      render: (_args, value) => {
        const lines = [
          `学习记录 ${value.stats.records} 条｜待改错因 ${value.stats.activeMistakes} 条｜生词 ${value.stats.vocabCount} 个（红旗 ${value.stats.flaggedWords} 个）`,
        ]
        if (value.contextPreview) lines.push('', '画像摘要：', value.contextPreview)
        if (value.mistakes.length) {
          lines.push('', '常犯错因：')
          for (const m of value.mistakes) {
            lines.push(`- ${m.subject ? `[${m.subject}] ` : ''}${m.title}（${m.count}次）${m.detail ? `：${m.detail}` : ''}`)
          }
        }
        if (value.recentNotes.length) {
          lines.push('', '近期学习记录：', ...value.recentNotes.map((n) => `- ${n}`))
        }
        if (value.hardWords.length) {
          lines.push('', '重点难词：', ...value.hardWords.map((w) => `- ${w}`))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
      presentationMeta: toolCard((_args, value) => recallToolCard(value)),
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const cap = Math.max(1, Math.min(15, Number.isInteger(args.limit) ? args.limit : 8))
      const rawStats = store.getStats()
      const context = store.getLearnerContext().slice(0, 800)
      const mistakes = store.listMistakes({ status: 'active', query: args.query || '', limit: cap }).map((m) => ({
        id: m.id,
        title: m.title,
        subject: m.subject || '',
        detail: (m.detail || '').slice(0, 160),
        count: Number(m.count) || 1,
      }))
      const recentNotes = store
        .listRecords({ query: args.query || '', limit: cap })
        .map((r) => `${r.occurred_on || String(r.received_at || '').slice(0, 10)} ${r.summary.slice(0, 140)}`)
      const { words } = store.listVocab({ onlyHard: true, limit: cap })
      const hardWords = words.map(
        (w) => `${w.flagged ? '[红旗]' : ''}${w.word}${w.meaning ? `（${w.meaning.slice(0, 40)}）` : ''}`,
      )
      return {
        ok: true,
        stats: {
          records: rawStats.records,
          activeMistakes: rawStats.activeMistakes,
          vocabCount: rawStats.vocabCount,
          flaggedWords: rawStats.flaggedWords,
        },
        contextPreview: context,
        mistakes,
        recentNotes,
        hardWords,
      }
    },
  })
}

function makeVocabTool(store) {
  return defineTool({
    name: 'study_vocab',
    host: 'independent',
    description:
      'Manage the vocabulary notebook and AnkiDroid loop: list hard/flagged words ("list_hard"), ' +
      'flag/unflag a word ("flag"), save a rewritten mnemonic and clear its flag ("save_mnemonic"), ' +
      'or export an Anki-ready TSV update package ("export_tsv").',
    parameters: {
      query: {
        type: 'string',
        enum: ['list_hard', 'flag', 'save_mnemonic', 'export_tsv'],
        required: true,
        description: 'Action: "list_hard", "flag", "save_mnemonic", or "export_tsv".',
      },
      name: {
        type: 'string',
        description: 'Target English word for "flag" or "save_mnemonic".',
      },
      description: {
        type: 'string',
        description: 'New concise Chinese mnemonic for "save_mnemonic".',
      },
      flagged: {
        type: 'boolean',
        description: 'Flag value for "flag" action (default true).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          headline: { type: 'string', required: true },
          message: { type: 'string' },
          tsv: { type: 'string' },
          words: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                word: { type: 'string', required: true },
                meaning: { type: 'string' },
                mnemonic: { type: 'string' },
                flagged: { type: 'boolean', required: true },
                lapses: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = [value.message || value.headline]
        if (value.tsv) {
          lines.push('', value.tsv)
        } else if (value.words.length) {
          for (const w of value.words) {
            lines.push(
              `- ${w.flagged ? '[红旗] ' : ''}${w.word}${w.meaning ? ` — ${w.meaning}` : ''}${w.mnemonic ? `｜助记：${w.mnemonic}` : ''}`,
            )
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
      presentationMeta: toolCard((_args, value) => vocabToolCard(value)),
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => false,
    execute: async (args) => {
      if (args.query === 'flag') {
        const word = String(args.name || '').trim()
        if (!word) {
          return { ok: false, headline: '缺少单词', message: '请告诉我要标红旗的单词。', words: [] }
        }
        const nextFlag = args.flagged === undefined ? true : Boolean(args.flagged)
        const existing = store.flagWord(word, nextFlag)
        const saved = existing || store.upsertWord({ word, flagged: nextFlag, source: 'chat' }).word
        return {
          ok: true,
          headline: nextFlag ? `已标红旗：${saved.word}` : `已取消红旗：${saved.word}`,
          message: nextFlag ? `「${saved.word}」已标红旗，打开「背单词 · Anki」面板可一键重写助记。` : `已取消「${saved.word}」的红旗。`,
          words: [
            {
              word: saved.word,
              meaning: saved.meaning || '',
              mnemonic: saved.mnemonic || '',
              flagged: Boolean(saved.flagged),
              lapses: Number(saved.lapses) || 0,
            },
          ],
        }
      }
      if (args.query === 'save_mnemonic') {
        const word = String(args.name || '').trim()
        const mnemonic = String(args.description || '').trim()
        if (!word || !mnemonic) {
          return { ok: false, headline: '参数不全', message: '保存助记需要单词和助记内容。', words: [] }
        }
        const existing = store.updateMnemonic(word, mnemonic, true)
        const saved = existing || store.upsertWord({ word, mnemonic, flagged: false, source: 'chat' }).word
        return {
          ok: true,
          headline: `已更新助记：${saved.word}`,
          message: `已保存「${saved.word}」的新助记并自动消掉红旗。`,
          words: [
            {
              word: saved.word,
              meaning: saved.meaning || '',
              mnemonic: saved.mnemonic || '',
              flagged: Boolean(saved.flagged),
              lapses: Number(saved.lapses) || 0,
            },
          ],
        }
      }
      if (args.query === 'export_tsv') {
        const { words } = store.listVocab({ limit: 200 })
        const tsv = exportAnkiUpdateTsv(words)
        return {
          ok: true,
          headline: `已生成 ${words.length} 词 Anki 导入包`,
          message: `共包含 ${words.length} 个单词；保存为 .tsv 后在 AnkiDroid 选「按首列更新现有笔记」即可更新助记。`,
          tsv,
          words: words.slice(0, 6).map((w) => ({
            word: w.word,
            meaning: w.meaning || '',
            mnemonic: w.mnemonic || '',
            flagged: Boolean(w.flagged),
            lapses: Number(w.lapses) || 0,
          })),
        }
      }
      const { words, anki_summary: anki } = store.listVocab({ onlyHard: true, limit: 12 })
      const effectiveWords = words.length ? words : store.listVocab({ limit: 12 }).words
      const limitHint = anki ? `（Anki 建议明日新词上限 ${anki.recommended_new_limit} 个）` : ''
      return {
        ok: true,
        headline: effectiveWords.length ? `重点难词 ${effectiveWords.length} 个` : '生词本还是空的',
        message: effectiveWords.length
          ? `挑出 ${effectiveWords.length} 个需要多看两眼的词${limitHint}：`
          : '生词本目前还没有词，可以把生词发给我或去面板导入 Anki 备份。',
        words: effectiveWords.map((w) => ({
          word: w.word,
          meaning: w.meaning || '',
          mnemonic: w.mnemonic || '',
          flagged: Boolean(w.flagged),
          lapses: Number(w.lapses) || 0,
        })),
      }
    },
  })
}

export function registerStudyTools(ctx, store) {
  const disposers = [
    ctx.tools.register(makeRememberTool(store)),
    ctx.tools.register(makeRecallTool(store)),
    ctx.tools.register(makeVocabTool(store)),
  ]
  ctx.effect(() => () => {
    for (const dispose of disposers) {
      if (typeof dispose === 'function') dispose()
    }
  })
}
