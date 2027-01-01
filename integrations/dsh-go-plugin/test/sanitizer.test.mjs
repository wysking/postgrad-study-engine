import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  cleanExistingMistakes,
  isGarbageMistakeText,
  normalizeMistakeCategory,
  stripSystemNoise,
  validateMistakeCandidate,
} from '../lib/sanitizer.mjs'
import { createStudyStore } from '../lib/store.mjs'

test('stripSystemNoise removes tags, dsh-ui blocks, and plugin echo lines', () => {
  const dirty = [
    '<study_buddy>内部记忆内容不应混入</study_buddy>',
    '<system-reminder>系统提示内容</system-reminder>',
    '```dsh-ui\n{"v":2,"type":"text"}\n```',
    '学习搭子当前状态（学习模式：开启）：',
    '词本：2000 词（标红旗 2 词）',
    '已记入错因本：**换元后忘了改积分上下限**',
  ].join('\n')
  const cleaned = stripSystemNoise(dirty)
  assert.equal(cleaned.includes('study_buddy'), false)
  assert.equal(cleaned.includes('system-reminder'), false)
  assert.equal(cleaned.includes('dsh-ui'), false)
  assert.equal(cleaned.includes('学习搭子当前状态'), false)
  assert.match(cleaned, /换元后忘了改积分上下限/)
})

test('isGarbageMistakeText blocks empty, placeholders, greetings, and stack traces', () => {
  for (const bad of [
    '',
    '   ',
    '待梳理错因',
    '待 梳 理 错 因',
    'Mistake note',
    '错因',
    '错题',
    '暂无',
    'N/A',
    'TODO',
    'test',
    '好的',
    '谢谢',
    '收到',
    '123456',
    '!!!???',
    'TypeError: Cannot read properties of undefined',
    'ENOENT: no such file or directory',
    '/sdcard/Download/anki.colpkg',
    '短',
    '错因A',
  ]) {
    assert.equal(isGarbageMistakeText(bad), true, `should reject: ${JSON.stringify(bad)}`)
  }
  for (const good of [
    '换元后漏改积分上下限',
    '忽略对数函数的定义域约束',
    '条件概率分母写反',
    'Forgot negative sign after integration',
  ]) {
    assert.equal(isGarbageMistakeText(good), false, `should accept: ${JSON.stringify(good)}`)
  }
})

test('validateMistakeCandidate infers category and composes detail from structured fields', () => {
  const res = validateMistakeCandidate({
    title: '三角换元忘改上下限',
    first_divergence: '令 t=sin x 后直接代入原上限',
    check_cue: '换元式写完立刻改写上下限',
    subject: '数学',
  })
  assert.equal(res.ok, true)
  assert.equal(res.cleaned.category, '条件漏看')
  assert.match(res.cleaned.detail, /错在：令 t=sin x/)
  assert.match(res.cleaned.detail, /避坑：换元式写完立刻改写上下限/)

  assert.equal(normalizeMistakeCategory('粗心算错'), '计算粗心')
  assert.equal(normalizeMistakeCategory('概念混了'), '概念混淆')
  assert.equal(normalizeMistakeCategory(''), '')

  const bad = validateMistakeCandidate({ title: '待梳理错因', detail: '随便' })
  assert.equal(bad.ok, false)
})

test('cleanExistingMistakes removes only dirty entries and store backs up before migrating v1 data', () => {
  const mixed = [
    { id: 'err-1', title: '待梳理错因', count: 1, status: 'active' },
    { id: 'err-2', title: '', count: 1, status: 'active' },
    { id: 'err-3', title: '<study_buddy>系统块</study_buddy>', count: 1, status: 'active' },
    { id: 'err-4', title: '分部积分正负号搞反', detail: '注意 uv - ∫vdu', subject: '数学', count: 2, status: 'active' },
    { id: 'err-5', title: '忽略定义域取值范围', count: 1, status: 'resolved' },
  ]
  const { cleaned, removedCount } = cleanExistingMistakes(mixed)
  assert.equal(removedCount, 3)
  assert.equal(cleaned.length, 2)

  // Verify silent migration from legacy v1.0 vault creates pre-migration-v1.json backup
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-mig-'))
  try {
    const store = createStudyStore({ rootDir: dir })
    mkdirSync(dirname(store.paths.mistakes), { recursive: true })
    writeFileSync(
      store.paths.mistakes,
      JSON.stringify({ schema_version: '1.0', items: mixed }, null, 2),
      'utf8',
    )
    const active = store.listMistakes({ status: 'active' })
    const tracking = store.listMistakes({ status: 'tracking' })
    assert.equal(active.length, 1)
    assert.equal(active[0].title, '分部积分正负号搞反')
    // Legacy resolved item migrates into consolidating tracking instead of vanishing
    assert.equal(tracking.length, 1)
    assert.equal(tracking[0].title, '忽略定义域取值范围')
    assert.equal(tracking[0].status, 'consolidating')
    assert.ok(tracking[0].due_at > Date.now())

    const migBackupPath = join(store.paths.backupsDir, 'pre-migration-v1.json')
    assert.equal(existsSync(migBackupPath), true)
    const backup = JSON.parse(readFileSync(migBackupPath, 'utf8'))
    assert.equal(backup.mistakes.length, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
