/**
 * Lazy-loaded high-frequency word packs (4 packs x 500 words = 2,000 words).
 * Stored as standalone JSON files under ./packs/ to keep startup memory minimal.
 */
import { readFileSync } from 'node:fs'

export const WORD_PACK_META = Object.freeze([
  Object.freeze({
    id: 'cet',
    file: 'cet.json',
    count: 500,
    label: Object.freeze({ zh: '四六级高频', en: 'CET-4/6 Core' }),
    description: Object.freeze({ zh: '听力与阅读常考 500 核心词', en: '500 core exam words' }),
  }),
  Object.freeze({
    id: 'postgrad',
    file: 'postgrad.json',
    count: 500,
    label: Object.freeze({ zh: '考研高频', en: 'Grad Exam Core' }),
    description: Object.freeze({ zh: '学术阅读与长难句 500 进阶词', en: '500 academic reading words' }),
  }),
  Object.freeze({
    id: 'ielts_toefl',
    file: 'ielts_toefl.json',
    count: 500,
    label: Object.freeze({ zh: '雅思 / 托福', en: 'IELTS / TOEFL' }),
    description: Object.freeze({ zh: '学术讲座与写作 500 学科词', en: '500 lecture & writing words' }),
  }),
  Object.freeze({
    id: 'daily_work',
    file: 'daily_work.json',
    count: 500,
    label: Object.freeze({ zh: '日常 / 职场进阶', en: 'Daily & Work' }),
    description: Object.freeze({ zh: '开会、邮件、沟通 500 实用词', en: '500 meeting & daily words' }),
  }),
])

const packCache = new Map()

function loadPackWords(meta) {
  if (packCache.has(meta.id)) return packCache.get(meta.id)
  const raw = readFileSync(new URL(`./packs/${meta.file}`, import.meta.url), 'utf8')
  const rows = JSON.parse(raw)
  const words = Object.freeze(
    rows
      .filter((r) => r && typeof r.w === 'string' && r.w.trim())
      .map((r) =>
        Object.freeze({
          word: r.w.trim(),
          meaning: typeof r.m === 'string' ? r.m.trim() : '',
          mnemonic: typeof r.h === 'string' ? r.h.trim() : '',
        }),
      ),
  )
  packCache.set(meta.id, words)
  return words
}

export function getWordPack(packId) {
  const key = String(packId || '').trim().toLowerCase()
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
    { label: en ? '30 words' : '先领 30 词', value: '30' },
    { label: en ? '100 words' : '先领 100 词', value: '100' },
    { label: en ? 'All 500' : '整套 500 词', value: '500' },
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
