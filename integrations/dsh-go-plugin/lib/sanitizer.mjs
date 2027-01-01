/**
 * 错因洁净卫兵（Sanitizer & Admission Gate）。
 * 负责在入库前剥离系统提示词、协议标签、插件回显文字，
 * 拦截空条目、无意义占位词、纯寒暄和报错堆栈，保证错因本始终干净。
 */

export const MISTAKE_CATEGORIES = Object.freeze([
  '概念混淆',
  '条件漏看',
  '步骤跳步',
  '计算粗心',
  '方法选错',
  '记忆遗漏',
])

const CATEGORY_ALIASES = [
  ['概念混淆', /概念|定义|混淆|分不清|弄混|理解错|含义|性质|定理条件|concept|confus/i],
  ['条件漏看', /条件|边界|上下限|定义域|取值|范围|漏看|忽略|前提|约束|符号|正负|bound|condition|domain|limit|sign/i],
  ['步骤跳步', /跳步|漏步|步骤|过程|顺序|推导|论证|没写|漏写|step|skip|derivation/i],
  ['计算粗心', /计算|算错|抄错|粗心|笔误|小数点|移项|通分|约分|求导错|积分错|漏乘|漏除|calc|arithmetic|typo/i],
  ['方法选错', /方法|思路|策略|选错|不会切入|公式用错|套错|方向错|method|approach|formula/i],
  ['记忆遗漏', /记不住|忘记|忘了|遗忘|背漏|默写|拼写|公式忘|词义|语法点|memory|forgot|recall/i],
]

const SELF_ECHO_LINE_RE =
  /^\s*(?:学习搭子当前状态|已记入错因本|已记住这次学习|已保存在手机本地|正在提炼错因|已标为改掉|已累加错因|再记错因|已记下新错因|又踩了一次|已更新助记|已收入生词本|已更新生词|已归档错因|已更新画像|已为当前对话开启学习模式|已暂停当前对话的学习模式|没存下来|未保存)/

const SELF_ECHO_PREFIX_RE =
  /^(?:学习搭子(?:提示)?|已记入错因本|已记住这次学习|已记下(?:新)?错因|已累加错因|再记错因|已标为改掉|已保存在手机本地|已转入巩固复测)[：:、，,\s]*/

const SYSTEM_TAG_PATTERNS = [
  /<study_buddy>[\s\S]*?<\/study_buddy>/gi,
  /<system[-_]reminder>[\s\S]*?<\/system[-_]reminder>/gi,
  /<context>[\s\S]*?<\/context>/gi,
  /```dsh-ui[\s\S]*?```/gi,
  /<\/?(?:study_buddy|system[-_]reminder|context)>/gi,
]

const PLACEHOLDER_EXACT_SET = new Set([
  '待梳理错因',
  'mistake note',
  'mistake',
  'error note',
  '错因',
  '错题',
  '学习错因',
  '新错因',
  '暂无',
  '无',
  '没有',
  '未知',
  '不知道',
  '未分类',
  '占位',
  'none',
  'n/a',
  'na',
  'null',
  'undefined',
  'tbd',
  'todo',
  'placeholder',
  '测试',
  'test',
  'testing',
  'ok',
  'okay',
  'yes',
  'no',
  '好的',
  '好',
  '行',
  '明白',
  '明白了',
  '收到',
  '了解',
  '了解了',
  '知道',
  '知道了',
  '懂了',
  '谢谢',
  '感谢',
  '多谢',
  '哈哈',
  '哈哈哈',
  '嗯',
  '哦',
  '啊',
  'hello',
  'hi',
  'thanks',
  'thank you',
  'got it',
  '你好',
  '您好',
  '再见',
  '拜拜',
])

const SYSTEM_ERROR_RE =
  /(?:^|\s)(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|Error):|\bat\s+\S+\s+\(.*:\d+:\d+\)|\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ETIMEDOUT)\b|node:internal\/|^\/(?:sdcard|storage\/emulated|data\/user\/)/i

const SELF_ECHO_STATS_LINE_RE =
  /^\s*(?:学习搭子当前状态|词本[：:\s]|待改错因[：:\s]|学习记录[：:\s]|指令[：:\s]|后台自动归档|防雪崩控量[：:\s]|Anki\s*明日建议)/

function normalizeLookupKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s,.;:!?，。；：！？、'"“”‘’()（）[\]【】·\-—_~`]+/g, ' ')
    .trim()
}

function compactText(text, maxChars) {
  const s = String(text || '').trim()
  if (!maxChars || s.length <= maxChars) return s
  return s.slice(0, maxChars).trim()
}

/** 将自由文本或中英文别名归入 6 类标准错因标签；无法归类时返回空串。 */
export function normalizeMistakeCategory(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  for (const cat of MISTAKE_CATEGORIES) {
    if (s === cat || s.includes(cat)) return cat
  }
  for (const [cat, pattern] of CATEGORY_ALIASES) {
    if (pattern.test(s)) return cat
  }
  return ''
}

/** 剥离系统标签、dsh-ui 块、插件自身回显、Markdown 标题符与多余空白。 */
export function stripSystemNoise(text) {
  let s = String(text || '')
  if (!s) return ''
  for (const re of SYSTEM_TAG_PATTERNS) {
    s = s.replace(re, ' ')
  }
  const keptLines = []
  for (const rawLine of s.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    if (SELF_ECHO_STATS_LINE_RE.test(line)) continue
    if (SELF_ECHO_LINE_RE.test(line)) {
      const stripped = line.replace(SELF_ECHO_PREFIX_RE, '').trim()
      if (!stripped) continue
      line = stripped
    }
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^[-*•]\s+/, '')
      .trim()
    if (line) keptLines.push(line)
  }
  return keptLines.join(' ').replace(/\s+/g, ' ').trim()
}

/** 判断清洗后的错因文本是否为空、占位词、纯寒暄或系统报错噪音。 */
export function isGarbageMistakeText(text) {
  const raw = String(text || '').trim()
  if (!raw) return true
  if (SYSTEM_ERROR_RE.test(raw)) return true
  if (SELF_ECHO_STATS_LINE_RE.test(raw)) return true

  const cleaned = stripSystemNoise(raw)
  if (!cleaned) return true
  if (SYSTEM_ERROR_RE.test(cleaned)) return true

  const key = normalizeLookupKey(cleaned)
  if (!key) return true
  if (PLACEHOLDER_EXACT_SET.has(key)) return true
  // 去掉空白后再查一次（应对“待 梳 理 错 因”等变体）
  const compactKey = key.replace(/\s+/g, '')
  if (PLACEHOLDER_EXACT_SET.has(compactKey)) return true

  // 检查是否包含足够的实质字符（中文 >= 3 或英文字母 >= 4）
  const cjkCount = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length
  const latinCount = (cleaned.match(/[A-Za-z]/g) || []).length
  if (cjkCount < 3 && latinCount < 4) return true

  // 纯数字/标点混杂无意义片段
  const strippedNoise = cleaned.replace(/[0-9\s,.;:!?，。；：！？、'"“”‘’()（）[\]【】·\-—_~`+=*/\\|<>＜＞]/g, '')
  if (!strippedNoise) return true

  return false
}

/**
 * 校验并清洗单条错因候选。
 * 返回 { ok: true, cleaned } 或 { ok: false, reason }。
 */
export function validateMistakeCandidate(input = {}) {
  const rawTitle = typeof input?.title === 'string' ? input.title : ''
  const title = compactText(stripSystemNoise(rawTitle), 80)
  if (!title) {
    return { ok: false, reason: '错因内容为空或仅含系统文字' }
  }
  if (isGarbageMistakeText(rawTitle) || isGarbageMistakeText(title)) {
    return { ok: false, reason: '这段内容像系统提示、占位词或寒暄，未记入错因本' }
  }

  const subject = compactText(stripSystemNoise(input?.subject || ''), 40)
  const firstDivergence = compactText(stripSystemNoise(input?.first_divergence ?? input?.firstDivergence ?? ''), 300)
  const checkCue = compactText(stripSystemNoise(input?.check_cue ?? input?.checkCue ?? ''), 200)
  const episodeNote = compactText(stripSystemNoise(input?.episodeNote ?? input?.episode_note ?? ''), 240)

  let detail = compactText(stripSystemNoise(input?.detail || ''), 1500)
  if (detail && SYSTEM_ERROR_RE.test(detail)) {
    detail = ''
  }
  if (!detail && (firstDivergence || checkCue)) {
    detail = [
      firstDivergence ? `错在：${firstDivergence}` : '',
      checkCue ? `避坑：${checkCue}` : '',
    ]
      .filter(Boolean)
      .join(' ｜ ')
  }

  // 自动补全错因分类（优先显式 category，否则从标题/详情中启发式归类）
  const explicitCat = normalizeMistakeCategory(input?.category || '')
  const category = explicitCat || normalizeMistakeCategory(`${title} ${firstDivergence} ${checkCue} ${detail}`)

  return {
    ok: true,
    cleaned: {
      title,
      detail,
      subject,
      category,
      first_divergence: firstDivergence,
      check_cue: checkCue,
      episodeNote,
    },
  }
}

/**
 * 静默清洗存量错因列表，仅移除确认为空、占位词或系统污染的脏条目，
 * 绝不误删用户真实的错因记录。
 */
export function cleanExistingMistakes(items = []) {
  if (!Array.isArray(items)) return { cleaned: [], removedCount: 0 }
  const cleaned = []
  let removedCount = 0
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      removedCount += 1
      continue
    }
    const rawTitle = typeof item.title === 'string' ? item.title : ''
    const check = validateMistakeCandidate({
      title: rawTitle,
      detail: item.detail,
      subject: item.subject,
      category: item.category,
      first_divergence: item.first_divergence,
      check_cue: item.check_cue,
    })
    if (!check.ok) {
      removedCount += 1
      continue
    }
    cleaned.push({
      ...item,
      title: check.cleaned.title,
      detail: check.cleaned.detail || item.detail || '',
      subject: check.cleaned.subject || '',
      category: check.cleaned.category || '',
      first_divergence: check.cleaned.first_divergence || '',
      check_cue: check.cleaned.check_cue || '',
    })
  }
  return { cleaned, removedCount }
}
