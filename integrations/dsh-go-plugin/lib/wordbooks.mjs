/**
 * Lazy-loaded deduplicated open-source wordbooks (11,476 unique words, 100% with refined hooks).
 * Stored as shared vocab_core.json.gz + per-syllabus index syllabi.json.gz to stay compact.
 */
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

export const WORD_PACK_META = Object.freeze([
  Object.freeze({
    id: 'postgrad',
    count: 5032,
    refinedHooks: 5032,
    label: Object.freeze({ zh: '考研大纲', en: 'Grad Exam' }),
    description: Object.freeze({ zh: '考研英语完整考纲（每词精修助记）', en: 'Full Postgrad syllabus with refined hooks' }),
  }),
  Object.freeze({
    id: 'cet4',
    count: 3901,
    refinedHooks: 3901,
    label: Object.freeze({ zh: '四级大纲', en: 'CET-4' }),
    description: Object.freeze({ zh: '四级完整考纲（每词精修助记）', en: 'Full CET-4 syllabus with refined hooks' }),
  }),
  Object.freeze({
    id: 'cet6',
    count: 5403,
    refinedHooks: 5403,
    label: Object.freeze({ zh: '六级大纲', en: 'CET-6' }),
    description: Object.freeze({ zh: '六级完整考纲（每词精修助记）', en: 'Full CET-6 syllabus with refined hooks' }),
  }),
  Object.freeze({
    id: 'ielts_toefl',
    count: 9296,
    refinedHooks: 9296,
    label: Object.freeze({ zh: '雅思/托福', en: 'IELTS / TOEFL' }),
    description: Object.freeze({ zh: '雅思与托福完整词表（每词精修助记）', en: 'Full IELTS & TOEFL list with refined hooks' }),
  }),
  Object.freeze({
    id: 'daily_work',
    count: 2000,
    refinedHooks: 2000,
    label: Object.freeze({ zh: '日常/职场', en: 'Daily & Work' }),
    description: Object.freeze({ zh: '高频沟通与职场实用词（每词精修助记）', en: 'High-frequency daily & work words with hooks' }),
  }),
])

const PACK_ALIASES = Object.freeze({
  cet: 'cet4',
})

let coreCache = null
let syllabiCache = null
const packCache = new Map()

function loadCoreData() {
  if (!coreCache) {
    const gz = readFileSync(new URL('./packs/vocab_core.json.gz', import.meta.url))
    const rows = JSON.parse(gunzipSync(gz).toString('utf8'))
    coreCache = Object.freeze(
      rows.map((r) =>
        Object.freeze({
          word: String(r.w || '').trim(),
          phonetic: typeof r.p === 'string' ? r.p.trim() : '',
          meaning: typeof r.m === 'string' ? r.m.trim() : '',
          mnemonic: typeof r.h === 'string' ? r.h.trim() : '',
        }),
      ),
    )
  }
  if (!syllabiCache) {
    const gz = readFileSync(new URL('./packs/syllabi.json.gz', import.meta.url))
    syllabiCache = JSON.parse(gunzipSync(gz).toString('utf8'))
  }
  return { core: coreCache, syllabi: syllabiCache }
}

function loadPackWords(meta) {
  if (packCache.has(meta.id)) return packCache.get(meta.id)
  const { core, syllabi } = loadCoreData()
  const indices = Array.isArray(syllabi[meta.id]) ? syllabi[meta.id] : []
  const words = Object.freeze(indices.map((i) => core[i]).filter((w) => w && w.word))
  packCache.set(meta.id, words)
  return words
}

export function getWordPack(packId) {
  const rawKey = String(packId || '').trim().toLowerCase()
  const key = PACK_ALIASES[rawKey] || rawKey
  const meta = WORD_PACK_META.find((p) => p.id === key)
  if (!meta) return null
  return {
    ...meta,
    words: loadPackWords(meta),
  }
}

export function wordPackOptions(locale) {
  const en = typeof locale === 'string' && locale.toLowerCase().startsWith('en')
  return WORD_PACK_META.map((p) => ({
    label: en ? `${p.label.en} (${p.count})` : `${p.label.zh} (${p.count}词)`,
    value: p.id,
  }))
}

export function packBatchOptions(locale) {
  const en = typeof locale === 'string' && locale.toLowerCase().startsWith('en')
  return [
    { label: en ? 'Full book' : '整本导入', value: 'all' },
  ]
}

const BAD_POS_RE = /(?:名词|动词|形容词|副词|衍生|常用|原形|复数|过去式|过去分词|现在分词|派生|变体|词性)/
const BAD_TEMPLATE_RE = /(?:拼写.+意思是|记住.+表示|读作.+就是|该词表示|这个词意思是)/
const ANCHOR_RE = /(?:谐音|音近|读音|念作|似|形似|像|拆成|拆作|拆为|拆开|拆分|词根|前缀|后缀|词缀|vs|VS|对比|区分|双写|首字母|拼写|字母|→|->|＝|=|\+)/
const STRIP_PUNCT_RE = /[\s,.;:!?，。；：！？、'"“”‘’()（）[\]【】·\-—_\/\\+→=:：|]/g

/**
 * Validate a built-in mnemonic hook against strict quality standards:
 * - Length 12..38 characters
 * - No POS/filler tags (名词/动词/形容词/副词/衍生/常用...)
 * - Must anchor spelling/root/pronunciation/contrast to core meaning
 * - Must not simply restate the Chinese meaning or use boilerplate templates
 */
export function lintMnemonic(word, meaning, mnemonic) {
  const reasons = []
  const w = String(word || '').trim()
  const m = String(meaning || '').trim()
  const h = String(mnemonic || '').trim()
  const len = [...h].length

  if (!h) {
    reasons.push('empty')
    return { ok: false, reasons }
  }
  if (len < 12) reasons.push(`too_short:${len}`)
  if (len > 38) reasons.push(`too_long:${len}`)
  if (BAD_POS_RE.test(h)) reasons.push('forbidden_pos_or_filler')
  if (BAD_TEMPLATE_RE.test(h)) reasons.push('boilerplate_template')

  const hasAsciiWord = /[A-Za-z]{2,}/.test(h)
  const hasAnchorWord = ANCHOR_RE.test(h)
  if (!hasAsciiWord && !hasAnchorWord) {
    reasons.push('missing_spelling_or_sound_anchor')
  }

  const normH = h.replace(STRIP_PUNCT_RE, '').toLowerCase()
  const normM = m.replace(STRIP_PUNCT_RE, '').toLowerCase()
  if (normM && normH === normM) {
    reasons.push('repeats_meaning_only')
  }
  if (w && normH === w.toLowerCase()) {
    reasons.push('repeats_word_only')
  }

  return { ok: reasons.length === 0, reasons }
}

export const WORD_PACKS = WORD_PACK_META.map((meta) => ({
  ...meta,
  get words() {
    return loadPackWords(meta)
  },
}))
