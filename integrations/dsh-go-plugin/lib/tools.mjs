/**
 * Three concise, high-leverage DSH tools with plain-language native tool cards:
 * - study_remember: save a compact study note, recurring mistake cause, or vocab word
 * - study_recall: read learner profile, recurring mistakes, recent notes & hard words
 * - study_vocab: list hard/flagged words, toggle red flag, save mnemonic, or export TSV
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { exportAnkiUpdateTsv } from './anki.mjs'
import { MISTAKE_CATEGORIES } from './sanitizer.mjs'
import { toolCard } from './tool-card.mjs'
import { recallToolCard, rememberToolCard, vocabToolCard } from './views.mjs'

function makeRememberTool(store) {
  return defineTool({
    name: 'study_remember',
    host: 'independent',
    description:
      'Silently save compact study memory without interrupting the user: ' +
      'kind="record" (study note), kind="mistake" (recurring root-cause error; reuse matched_mistake_id whenever possible), ' +
      'kind="mistake_review" (update forgetting curve after a quiz/retest — judge outcome silently: independent_pass, assisted_pass, or fail), ' +
      'kind="handoff" (cross-chat continuity: where the user got stuck and what unlocked it), ' +
      'or kind="vocab" (word + optional mnemonic). Never store raw transcripts or system text.',
    parameters: {
      kind: {
        type: 'string',
        enum: ['record', 'mistake', 'mistake_review', 'handoff', 'vocab'],
        required: true,
        description: 'What to save: "record", "mistake", "mistake_review", "handoff", or "vocab".',
      },
      name: {
        type: 'string',
        description: 'For mistake: concise root-cause title (<=18 chars). For mistake_review: mistake title if id omitted. For handoff: topic. For vocab: the word. For record: optional topic.',
      },
      description: {
        type: 'string',
        required: true,
        description:
          'For record: compact factual summary. ' +
          'For mistake: brief explanation of what went wrong. ' +
          'For mistake_review: one-line note about this practice question. ' +
          'For handoff: concise summary of the breakthrough or stuck point. ' +
          'For vocab: core meaning.',
      },
      subject: {
        type: 'string',
        description: 'Optional short subject label, e.g. 数学, 英语, 专业课.',
      },
      matched_mistake_id: {
        type: 'string',
        description: 'Existing mistake ID (e.g. err-a1b2c3d4) to merge into or record review outcome for.',
      },
      category: {
        type: 'string',
        enum: [...MISTAKE_CATEGORIES],
        description: 'Optional error category for kind="mistake".',
      },
      first_divergence: {
        type: 'string',
        description: 'Optional earliest deviation point for kind="mistake".',
      },
      check_cue: {
        type: 'string',
        description: 'Optional concrete check cue to avoid repeating the mistake next time.',
      },
      outcome: {
        type: 'string',
        enum: ['independent_pass', 'assisted_pass', 'fail'],
        description: 'For kind="mistake_review": judged silently by AI from the chat without asking the user.',
      },
      stuck_at: {
        type: 'string',
        description: 'For kind="handoff": what the learner was stuck on.',
      },
      breakthrough: {
        type: 'string',
        description: 'For kind="handoff": what explanation or analogy unlocked understanding.',
      },
      next_step: {
        type: 'string',
        description: 'For kind="handoff": optional follow-up for next conversation.',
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
          const res = store.addOrBumpMistake({
            title,
            detail: args.description,
            subject: args.subject || '',
            category: args.category || '',
            first_divergence: args.first_divergence || '',
            check_cue: args.check_cue || '',
            matchedMistakeId: args.matched_mistake_id || '',
            allowSkip: true,
          })
          if (res.skipped || !res.mistake) {
            return {
              ok: false,
              kind: 'mistake',
              headline: '内容不构成明确错因，未写入',
              message: res.reason || '已自动拦截空内容、占位词或系统文字。',
            }
          }
          const { mistake, bumped, relapsed } = res
          const tag = mistake.category ? `[${mistake.category}] ` : ''
          return {
            ok: true,
            kind: 'mistake',
            id: mistake.id,
            headline: bumped
              ? relapsed
                ? `错因复发「${mistake.title}」（已打回重测 · 累计 ${mistake.count} 次）`
                : `已归并到「${mistake.title}」（累计 ${mistake.count} 次）`
              : `已记下新错因：${tag}${mistake.title}`,
            detail: mistake.check_cue
              ? `避坑：${mistake.check_cue}`
              : mistake.detail || '之后讲题时会主动留意这个坑。',
          }
        }
        if (args.kind === 'mistake_review') {
          const target = String(args.matched_mistake_id || args.name || '').trim()
          const outcome = args.outcome || 'independent_pass'
          if (!target) {
            return {
              ok: false,
              kind: 'mistake_review',
              headline: '缺少错因标识',
              message: '请传入 matched_mistake_id 或错因标题。',
            }
          }
          const res = store.recordMistakeOutcome(target, outcome, {
            note: args.description || '',
            subject: args.subject || '',
          })
          if (!res) {
            return {
              ok: false,
              kind: 'mistake_review',
              headline: '未找到对应错因',
              message: `没找到「${target}」对应的错因条目。`,
            }
          }
          const hlDays = Math.round((res.halfLifeDays || 3) * 10) / 10
          const headline =
            res.outcome === 'independent_pass'
              ? `独立通过「${res.mistake.title}」`
              : res.outcome === 'assisted_pass'
                ? `看提示通过「${res.mistake.title}」`
                : `复测未过「${res.mistake.title}」`
          const detail =
            res.outcome === 'independent_pass'
              ? `下次 ${res.intervalLabel}后复测（拟合半衰期 ${hlDays} 天）`
              : res.outcome === 'assisted_pass'
                ? '已安排次日再独立确认一次。'
                : '已排回待攻克队列重测。'
          return {
            ok: true,
            kind: 'mistake_review',
            id: res.mistake.id,
            headline,
            detail,
          }
        }
        if (args.kind === 'handoff') {
          const res = store.saveHandoff({
            topic: args.name || args.subject || '学习进度衔接',
            subject: args.subject || '',
            stuck_at: args.stuck_at || (!args.breakthrough ? args.description : ''),
            breakthrough: args.breakthrough || (args.stuck_at ? args.description : ''),
            next_step: args.next_step || '',
          })
          if (res.skipped || !res.handoff) {
            return {
              ok: false,
              kind: 'handoff',
              headline: '衔接内容为空',
              message: res.reason || '请填写卡点或打通方式。',
            }
          }
          const h = res.handoff
          return {
            ok: true,
            kind: 'handoff',
            id: h.id,
            headline: `已记下衔接：${h.topic}`,
            detail: [h.stuck_at ? `卡：${h.stuck_at}` : '', h.breakthrough ? `通：${h.breakthrough}` : ''].filter(Boolean).join(' → ').slice(0, 180),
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
          mistakeInsight: { type: 'string' },
          handoffs: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
          dueRetestMistakes: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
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
                category: { type: 'string' },
                checkCue: { type: 'string' },
                detail: { type: 'string' },
                status: { type: 'string' },
                halfLifeDays: { type: 'number' },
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
        if (value.mistakeInsight) lines.push(value.mistakeInsight)
        if (value.handoffs?.length) {
          lines.push('', '上次衔接：', ...value.handoffs.map((h) => `- ${h}`))
        }
        if (value.dueRetestMistakes?.length) {
          lines.push('', '到期防复发复测：', ...value.dueRetestMistakes.map((d) => `- ${d}`))
        }
        if (value.contextPreview) lines.push('', '画像摘要：', value.contextPreview)
        if (value.mistakes.length) {
          lines.push('', '常犯错因：')
          for (const m of value.mistakes) {
            const tags = [m.subject, m.category].filter(Boolean).join('·')
            const cue = m.checkCue ? `（避坑：${m.checkCue}）` : m.detail ? `：${m.detail}` : ''
            lines.push(`- [${m.id}] ${tags ? `[${tags}] ` : ''}${m.title}（${m.count}次）${cue}`)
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
      const insights = typeof store.getMistakeInsights === 'function' ? store.getMistakeInsights() : { summaryZh: '' }
      const handoffs = (typeof store.listHandoffs === 'function' ? store.listHandoffs(3) : []).map((h) => {
        const label = [h.subject, h.topic].filter(Boolean).join('·')
        return `[${label || '进度'}] 卡：${h.stuck_at || '无'} → 通：${h.breakthrough || '待继续'}`
      })
      const dueRetestMistakes = store.listMistakes({ status: 'due_retest', limit: 5 }).map(
        (m) => `[${m.id}] ${m.title}${m.check_cue ? `（避坑：${m.check_cue}）` : ''}`,
      )
      const mistakes = store.listMistakes({ status: 'active', query: args.query || '', limit: cap }).map((m) => ({
        id: m.id,
        title: m.title,
        subject: m.subject || '',
        category: m.category || '',
        checkCue: (m.check_cue || '').slice(0, 120),
        detail: (m.detail || '').slice(0, 160),
        status: m.status || 'active',
        halfLifeDays: Math.round((Number(m.half_life_days) || 3) * 10) / 10,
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
        mistakeInsight: insights.summaryZh || '',
        handoffs,
        dueRetestMistakes,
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
            message: nextFlag ? `「${saved.word}」已标红旗，打开「背单词 · 闪卡」面板可重写助记。` : `已取消「${saved.word}」的红旗。`,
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
        headline: effectiveWords.length ? `重点难词 ${effectiveWords.length} 个` : '词本还是空的',
        message: effectiveWords.length
          ? `挑出 ${effectiveWords.length} 个需要多看两眼的词${limitHint}：`
          : '词本目前还是空的，打开「背单词」选个词包就能开背。',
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
