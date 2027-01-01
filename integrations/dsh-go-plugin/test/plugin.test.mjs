import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateRawSync, zstdCompressSync } from 'node:zlib'
import test from 'node:test'
import { buildStudyPromptBlock } from '../lib/prompt.mjs'
import {
  buildAskAiMnemonicPrompt,
  buildMnemonicPrompt,
  consolidateMemory,
  createAutoArchiver,
  extractMistakeFromDialogue,
  extractRecentDialogue,
  hasStudyRememberCall,
  looksLikeStudyDialogue,
  MNEMONIC_SYSTEM,
  REWRITE_ANGLES,
  rewriteFlaggedMnemonics,
  rewriteSingleMnemonic,
} from '../lib/reviewer.mjs'
import { createStudyStore } from '../lib/store.mjs'
import { toolCard } from '../lib/tool-card.mjs'
import { buildStripData, memoryPanelData, memoryPanelView, recallToolCard, rememberToolCard, vocabPanelData, vocabPanelView, vocabToolCard } from '../lib/views.mjs'
import { getWordPack, lintMnemonic, WORD_PACKS } from '../lib/wordbooks.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')

let stubInstalled = false
function ensureToolsStub() {
  if (stubInstalled) return
  stubInstalled = true
  const stubUrl = `data:text/javascript,${encodeURIComponent('export const defineTool = (o) => o')}`
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/dsh-tools') return { url: stubUrl, shortCircuit: true }
      return next(specifier, context)
    },
  })
}

function makeFakeRoute(replyText) {
  return {
    provider: 'mock',
    model: 'mock-flash',
    llm: {
      prepareCall: async () => ({
        config: {},
        stream: async function* () {
          yield { type: 'text-delta', text: replyText }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    },
  }
}

function makeMockCtx(services) {
  const events = new Map()
  const effects = []
  return {
    events,
    effects,
    tools: services.tools,
    get: (k) => services[k],
    on: (ev, fn) => {
      const list = events.get(ev) || []
      list.push(fn)
      events.set(ev, list)
      return () => {}
    },
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
    },
    inject: (deps, cb) => {
      if (deps.every((d) => services[d] !== undefined)) {
        cb({
          get: (k) => services[k],
          effect: (fn) => {
            const cleanup = fn()
            if (typeof cleanup === 'function') effects.push(cleanup)
          },
          dshGo: services.dshGo,
        })
      }
    },
  }
}

function makeTinyAnkiDb(colPath, word = 'lucid', flag = 1) {
  rmSync(colPath, { force: true })
  const db = new DatabaseSync(colPath)
  try {
    db.exec(`
      CREATE TABLE col (crt INTEGER PRIMARY KEY);
      CREATE TABLE decks (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE notes (id INTEGER PRIMARY KEY, flds TEXT NOT NULL);
      CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER NOT NULL, did INTEGER NOT NULL, queue INTEGER NOT NULL, due INTEGER NOT NULL, lapses INTEGER NOT NULL, flags INTEGER NOT NULL);
      CREATE TABLE revlog (id INTEGER PRIMARY KEY, cid INTEGER NOT NULL, ease INTEGER NOT NULL, time INTEGER NOT NULL, type INTEGER NOT NULL);
    `)
    db.prepare('INSERT INTO col (crt) VALUES (?)').run(Math.floor(Date.UTC(2026, 11, 1) / 1000))
    db.prepare('INSERT INTO decks (id, name) VALUES (?, ?)').run(1, 'Default')
    db.prepare('INSERT INTO notes (id, flds) VALUES (?, ?)').run(1, `${word}\x1f清晰的\x1fHIDDEN_HOOK`)
    db.prepare('INSERT INTO cards (id, nid, did, queue, due, lapses, flags) VALUES (?, ?, ?, ?, ?, ?, ?)').run(1, 1, 1, 2, 18, 4, flag)
  } finally {
    db.close()
  }
}

function makeTinyColpkg(dir) {
  const colPath = join(dir, 'mini.anki2')
  makeTinyAnkiDb(colPath)
  const zstdBytes = zstdCompressSync(readFileSync(colPath))
  const nameBuf = Buffer.from('collection.anki21b', 'utf8')
  const compressed = deflateRawSync(zstdBytes)
  const local = Buffer.alloc(30 + nameBuf.length)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(zstdBytes.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  nameBuf.copy(local, 30)
  const cdOffset = local.length + compressed.length
  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(8, 10)
  cd.writeUInt32LE(compressed.length, 20)
  cd.writeUInt32LE(zstdBytes.length, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  nameBuf.copy(cd, 46)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  return Buffer.concat([local, compressed, cd, eocd])
}

test('built-in wordbooks load 5 deduplicated ECDICT books with 100% lint-clean hooks and cet alias', () => {
  assert.deepEqual(WORD_PACKS.map((p) => p.id), ['postgrad', 'cet4', 'cet6', 'ielts_toefl', 'daily_work'])
  assert.equal(getWordPack('cet').id, 'cet4')

  const minExpected = {
    postgrad: 4500,
    cet4: 3500,
    cet6: 4500,
    ielts_toefl: 7000,
    daily_work: 1800,
  }
  const failures = []
  const uniqueWords = new Map()
  const prefixCounts = new Map()
  let totalWords = 0
  let totalPhonetic = 0

  for (const pack of WORD_PACKS) {
    assert.ok(pack.words.length >= minExpected[pack.id], `${pack.id} too small: ${pack.words.length}`)
    assert.equal(pack.words.length, pack.count, `${pack.id} meta count mismatch`)
    assert.equal(pack.refinedHooks, pack.count, `${pack.id} refinedHooks should equal count`)
    const unique = new Set(pack.words.map((w) => w.word.toLowerCase()))
    assert.equal(unique.size, pack.words.length, `${pack.id} has duplicate words`)
    totalWords += pack.words.length

    for (const w of pack.words) {
      assert.ok(w.word && w.meaning, `${pack.id}:${w.word} missing word or meaning`)
      assert.ok(w.mnemonic, `${pack.id}:${w.word} missing mnemonic`)
      if (w.phonetic) totalPhonetic += 1
      const key = w.word.toLowerCase()
      if (!uniqueWords.has(key)) {
        uniqueWords.set(key, w)
        const check = lintMnemonic(w.word, w.meaning, w.mnemonic)
        if (!check.ok) {
          failures.push(`${pack.id}:${w.word}:${check.reasons.join(',')}:${w.mnemonic}`)
        }
        const p6 = [...w.mnemonic].slice(0, 6).join('')
        prefixCounts.set(p6, (prefixCounts.get(p6) || 0) + 1)
      }
    }
  }
  let maxPrefixCount = 0
  let maxPrefix = ''
  for (const [prefix, cnt] of prefixCounts.entries()) {
    if (cnt > maxPrefixCount) {
      maxPrefixCount = cnt
      maxPrefix = prefix
    }
  }
  assert.equal(failures.length, 0, `Mnemonic lint failures (${failures.length}):\n${failures.slice(0, 20).join('\n')}`)
  assert.ok(totalWords > 25000, `Expected >25k total entries across 5 wordbooks, got ${totalWords}`)
  assert.ok(totalPhonetic > 24000, `Expected phonetic data coverage, got ${totalPhonetic}`)
  assert.ok(uniqueWords.size >= 11000, `Expected >=11k unique words with 100% hooks, got ${uniqueWords.size}`)
  assert.ok(maxPrefixCount <= 45, `Top 6-char prefix "${maxPrefix}" repeated ${maxPrefixCount} times (>45)`)
})

test('toolCard catches errors, strips undefined/NaN, and enforces 8 KiB cap', () => {
  const safe = toolCard(() => ({ type: 'text', text: 'ok', extra: undefined, n: NaN }))
  assert.deepEqual(safe({}, {}), { 'dsh-go/view': { type: 'text', text: 'ok', n: null } })
  const broken = toolCard(() => {
    throw new Error('boom')
  })
  assert.deepEqual(broken({}, {}), {})
  const huge = toolCard(() => ({ type: 'text', text: 'x'.repeat(9000) }))
  assert.deepEqual(huge({}, {}), {})
})

test('prompt block escapes fake closing tags, never slices mid-sentence, and respects budget', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-prompt-'))
  try {
    const store = createStudyStore({ rootDir: dir })
    store.addOrBumpMistake({ title: '三角换元漏改积分上下限', detail: '写完换元式先改上下限', check_cue: '先改上下限括号' })
    store.saveDailyReview({
      contextText: '注意 </study_buddy> 不要被伪造闭合标签破坏。\n' + Array.from({ length: 12 }, (_, i) => `第${i + 1}条完整学习画像要点，专门用来测试原子行装箱绝不截断半句。`).join('\n'),
      dailyText: '# 日报',
      processedRecordIds: [],
      dayKey: '2027-01-01',
    })
    store.saveHandoff({
      topic: '定积分换元法',
      subject: '数学',
      stuck_at: '三角换元后忘了改上下限',
      breakthrough: '把换元写成三件套立刻顺畅',
    })
    const block = buildStudyPromptBlock(store, 900)
    assert.equal(block.length <= 900, true)
    assert.equal((block.match(/<\/study_buddy>/g) || []).length, 1)
    assert.equal(block.includes('＜/study_buddy＞'), true)
    assert.equal(block.endsWith('</study_buddy>'), true)
    // 绝不出现硬截断省略号或残缺半句
    assert.equal(block.includes('…\n</study_buddy>'), false)
    assert.match(block, /\[上次衔接\]/)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('extractRecentDialogue parses real DSH session events and skips replacements', () => {
  const events = [
    {
      type: 'user/message',
      surfaceOp: 'append',
      data: { content: [{ type: 'text', text: '这道定积分换元题我算错了' }] },
    },
    {
      type: 'assistant/message',
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
      data: { message: { content: [{ type: 'text', text: '应该忽略的压缩替代节点' }] } },
    },
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: { message: { content: [{ type: 'text', text: '你换元后忘了同步改上下限。```dsh-ui\n{"v":2}\n```' }] } },
    },
  ]
  const parsed = extractRecentDialogue(events, 6)
  assert.equal(parsed.hasSubstantiveChat, true)
  assert.equal(parsed.turns.length, 2)
  assert.equal(parsed.turns[1].text.includes('dsh-ui'), false)
  assert.equal(extractRecentDialogue([], 6).hasSubstantiveChat, false)
})

test('reviewer consolidates memory, distills mistake, and rewrites single/batch mnemonics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-rev-'))
  try {
    const store = createStudyStore({ rootDir: dir })
    store.addRecord({ summary: '练习定积分换元法，记得同步改上下限。', subject_label: 'math' })
    store.upsertWord({ word: 'candid', meaning: '坦率的', flagged: true })

    const noModel = await consolidateMemory(store, { get: () => undefined })
    assert.equal(noModel.status, 'no_model')
    assert.equal(store.pendingReviewRecords().length, 1)

    const route = makeFakeRoute('### 最近在学什么\n在练定积分换元法。\n### 最常踩的错因\n暂未重复。')
    const ok = await consolidateMemory(store, {}, { route })
    assert.equal(ok.status, 'updated')
    assert.equal(store.pendingReviewRecords().length, 0)

    const dist = await extractMistakeFromDialogue(
      [
        { role: 'user', text: '换元题做错了' },
        { role: 'assistant', text: '忘记同时替换上下限了' },
      ],
      {},
      { route: makeFakeRoute('{"found":true,"title":"换元忘改上下限","category":"条件漏看","first_divergence":"代入原上限","check_cue":"先改上下限","subject":"数学","summary":"定积分换元漏改区间","outcome":"fail"}') },
    )
    assert.equal(dist.status, 'ok')
    assert.equal(dist.mode, 'llm')
    assert.equal(dist.title, '换元忘改上下限')
    assert.equal(dist.category, '条件漏看')

    // 无模型时绝不生成占位错因，而是安全跳过
    const noModelDist = await extractMistakeFromDialogue(
      [{ role: 'user', text: '三角恒等变换符号老搞反，帮我看看' }],
      { get: () => undefined },
    )
    assert.equal(noModelDist.status, 'skipped')

    const mRes = await rewriteFlaggedMnemonics(store, {}, { route: makeFakeRoute('[{"word":"candid","mnemonic":"看得到心里话，坦率的"}]') })
    assert.equal(mRes.status, 'updated')
    assert.equal(mRes.updated, 1)

    const single = await rewriteSingleMnemonic(store, {}, 'candid', { route: makeFakeRoute('[{"word":"candid","mnemonic":"坦诚见底，非常直率"}]') })
    assert.equal(single.status, 'updated')
    assert.equal(single.word.flagged, false)
    assert.match(single.word.mnemonic, /坦诚见底/)

    // Style-sample few-shot injection and angle-switching prompt
    assert.match(MNEMONIC_SYSTEM, /词性/)
    assert.match(MNEMONIC_SYSTEM, /不同/)
    store.upsertWord({ word: 'lucid', meaning: '清晰的', mnemonic: 'luc(光)+id→透亮清晰不浑浊', source: 'manual' })
    store.toggleStyleSample('lucid', true)
    let capturedPrompt = ''
    const captureRoute = {
      provider: 'mock',
      model: 'mock-flash',
      llm: {
        prepareCall: async () => ({
          config: {},
          stream: async function* (opts) {
            capturedPrompt = opts.messages[0].content[0].text
            yield { type: 'text-delta', text: '[{"word":"candid","mnemonic":"can(能)+did(做)→敢做敢说不遮掩"}]' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      },
    }
    const styled = await rewriteSingleMnemonic(store, {}, 'candid', { route: captureRoute })
    assert.equal(styled.status, 'updated')
    assert.equal(styled.word.mnemonic_source, 'ai')
    assert.match(capturedPrompt, /lucid/)
    assert.match(capturedPrompt, /用户偏好风格样本/)
    assert.match(capturedPrompt, /坦诚见底/)
    assert.match(capturedPrompt, /已否决的旧助记/)
    assert.match(capturedPrompt, /本轮强制创意角度/)
    assert.match(buildMnemonicPrompt([{ word: 'a', meaning: 'b', oldMnemonic: '旧' }], []), /旧/)

    // Consecutive rewrites rotate angles, record rejected_mnemonics, support plain-text fallback, and retry duplicates.
    store.upsertWord({ word: 'alternative', phonetic: 'ɔːlˈtɜːnətɪv', meaning: '替代的；备选方案', mnemonic: 'alter(另一个)+native(本土的)→替代方案', source: 'pack' })
    const seenAngles = []
    let callIdx = 0
    const rotatingRoute = {
      provider: 'mock',
      model: 'mock-flash',
      llm: {
        prepareCall: async () => ({
          config: {},
          stream: async function* (opts) {
            callIdx += 1
            const txt = opts.messages[0].content[0].text
            const matched = REWRITE_ANGLES.find((a) => txt.includes(a.label))
            seenAngles.push(matched?.id)
            if (callIdx === 1) {
              // Single JSON object response
              yield { type: 'text-delta', text: '{"word":"alternative","mnemonic":"谐音“奥特那踢我”：主力不在只好找替补上阵"}' }
            } else if (callIdx === 2) {
              // Duplicate old hook forces retry with next angle
              yield { type: 'text-delta', text: '[{"word":"alternative","mnemonic":"谐音“奥特那踢我”：主力不在只好找替补上阵"}]' }
            } else {
              // Plain-text fallback on max-tokens truncation
              yield { type: 'text-delta', text: '助记：点外卖主食售罄，弹出的第二选项就是备选方案' }
              yield { type: 'finish', reason: { kind: 'max-tokens' } }
              return
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      },
    }
    const r1 = await rewriteSingleMnemonic(store, {}, 'alternative', { route: rotatingRoute })
    assert.equal(r1.status, 'updated')
    assert.equal(r1.word.mnemonic_rewrite_count, 1)
    assert.ok(r1.word.rejected_mnemonics.includes('alter(另一个)+native(本土的)→替代方案'))

    const r2 = await rewriteSingleMnemonic(store, {}, 'alternative', { route: rotatingRoute })
    assert.equal(r2.status, 'updated')
    assert.equal(r2.word.mnemonic_rewrite_count, 2)
    assert.match(r2.word.mnemonic, /第二选项/)
    assert.notEqual(seenAngles[0], seenAngles[1])
    assert.notEqual(seenAngles[1], seenAngles[2])

    const askPrompt = buildAskAiMnemonicPrompt(r2.word, 'zh-CN')
    assert.match(askPrompt, /alternative/)
    assert.match(askPrompt, /ɔːlˈtɜːnətɪv/)
    assert.match(askPrompt, /study_vocab/)
    assert.match(askPrompt, /避开我之前嫌弃过的旧助记/)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('plugin 0.6.0 supports forgetting-curve mistakes, handoff, clean guard, two-step delete, one-tap hook swap, and full budgets', async () => {
  ensureToolsStub()
  const mod = await import(pathToFileURL(join(PLUGIN_ROOT, 'lib/index.mjs')).href)
  assert.equal(mod.inject.includes('dshGo'), false)

  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '0.6.0')
  assert.equal(pkg.dshGo.contributes['composer.actions'][0].effect.page, 'panel:anki-vocab')
  assert.equal(pkg.dshGo.contributes['session.actions'][0].id, 'toggle-study-mode')

  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-host-'))
  try {
    const tools = new Map()
    const actions = new Map()
    const panels = new Map()
    const strips = new Map()
    let promptEntry = null
    let studyCommand = null
    const llmCallArgs = []
    const colpkgBytes = makeTinyColpkg(dir)
    const autoAnkiPath = join(dir, 'collection.anki2')
    makeTinyAnkiDb(autoAnkiPath, 'pragmatic', 1)

    const sessionsMap = new Map([
      [
        'chat-active',
        {
          id: 'chat-active',
          snapshotEvents: () => [
            { type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: '这题导数符号怎么又错了？' }] } },
            { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '链式求导时漏乘了内层导数。' }] } } },
          ],
        },
      ],
      ['chat-empty', { id: 'chat-empty', snapshotEvents: () => [] }],
    ])

    const dshGo = {
      on: (id, fn) => actions.set(id, fn),
      panel: (id, def) => panels.set(id, def),
      strip: (id, fn) => strips.set(id, fn),
      readPickedFile: (handle) => {
        assert.equal(handle, 'h-colpkg')
        return Buffer.from(colpkgBytes)
      },
    }
    const baseServices = {
      tools: {
        register: (def) => {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
      sessions: { get: (id) => sessionsMap.get(id) },
      systemPrompt: {
        context: (entry) => {
          promptEntry = entry
          return () => {}
        },
      },
      commands: {
        register: (cmd) => {
          studyCommand = cmd
          return () => {}
        },
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'mock', model: 'mock-flash', reasoningEffort: 'high' }),
      },
      llm: {
        prepareCall: async (args) => {
          llmCallArgs.push(args)
          return {
            config: {},
            stream: async function* () {
              yield {
                type: 'text-delta',
                text: '{"title":"漏乘内层导数","detail":"复合函数求导逐层乘","subject":"math","summary":"链式法则漏乘内层"}',
              }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        },
      },
      dshGo,
    }
    const ctx = makeMockCtx(baseServices)

    mod.apply(ctx, {
      storeRoot: dir,
      ankiScanConfig: { directPaths: [autoAnkiPath], scanDirs: [] },
      tsvExportDirs: [dir],
    })

    // 0. Empty study-memory screen uses the unified 3-tab layout with Settings pinned top-right.
    const emptyStore = createStudyStore({ rootDir: dir })
    assert.equal(emptyStore.getSettings().auto_archive, false)
    assert.equal(emptyStore.getSettings().auto_consolidate, false)
    const memEmptyView = memoryPanelView(emptyStore, {}, { locale: 'zh-CN', features: ['files'] })
    const emptyTabs = memEmptyView.children[1]
    assert.equal(emptyTabs.type, 'tabs')
    assert.deepEqual(emptyTabs.items.map((it) => it.label), ['错因本', '记忆', '设置'])
    assert.equal(emptyTabs.items[0].children[0].type, 'emptyState')
    assert.equal(emptyTabs.items[0].children[0].action.action, 'archive-now')
    const emptySettingsJson = JSON.stringify(emptyTabs.items[2])
    assert.equal(emptySettingsJson.includes('save-settings'), true)
    assert.equal(emptySettingsJson.includes('backup-data'), true)
    assert.equal(emptySettingsJson.includes('submit-feedback-github'), true)
    assert.equal(emptySettingsJson.includes('"collapsible"'), false)
    assert.deepEqual(panels.get('anki-vocab').actions['open-settings-panel']({}, { locale: 'zh-CN' }), {
      type: 'open',
      page: 'panel:study-memory',
    })

    // 1. Blank chat log-mistake opens native form directly.
    const blankRes = actions.get('log-mistake')({ sessionId: 'chat-empty' }, { locale: 'zh-CN' })
    assert.deepEqual(blankRes, { type: 'open', page: 'panel:study-memory' })

    // 2. Active chat log-mistake runs pending background distill and strips reasoningEffort.
    const activeRes = actions.get('log-mistake')({ sessionId: 'chat-active' }, { locale: 'zh-CN' })
    assert.ok(activeRes.pending)
    const deferred = await activeRes.result(new AbortController().signal)
    assert.ok(Array.isArray(deferred))
    assert.deepEqual(deferred.map((e) => e.type), ['patch', 'toast'])
    assert.match(deferred[1].text, /漏乘内层导数/)
    assert.equal(llmCallArgs.length, 1)
    assert.equal('reasoningEffort' in llmCallArgs[0], false)

    // 2b. Per-session prompt injection (<= 1100 chars when on, 0 chars when off via toggle or /study off).
    assert.ok(promptEntry)
    const activePrompt = promptEntry.text({ agent: { session: { id: 'chat-active' } } })
    assert.ok(activePrompt.length > 0 && activePrompt.length <= 1100)
    const toggledOff = actions.get('toggle-study-mode')({ sessionId: 'chat-active' }, { locale: 'zh-CN' })
    assert.equal(toggledOff[0].type, 'refresh')
    assert.equal(promptEntry.text({ agent: { session: { id: 'chat-active' } } }), '')
    assert.match(buildStripData(emptyStore.getStats(), 'zh-CN', { studyEnabled: false }).text, /已暂停/)

    assert.ok(studyCommand)
    await studyCommand.handler({ rawInput: 'on', session: { id: 'chat-active' } })
    assert.ok(promptEntry.text({ agent: { session: { id: 'chat-active' } } }).length > 0)
    await studyCommand.handler({ rawInput: 'off', session: { id: 'chat-active' } })
    assert.equal(promptEntry.text({ agent: { session: { id: 'chat-active' } } }), '')
    await studyCommand.handler({ rawInput: 'on', session: { id: 'chat-active' } })

    // 3. Settings form toggle + inline mistake form & resolve-mistake.
    const savedSettings = panels.get('study-memory').actions['save-settings'](
      { sessionId: 'chat-active' },
      {
        locale: 'zh-CN',
        value: {
          values: {
            'data.settingsForm.sessionStudyMode': true,
            'data.settingsForm.defaultStudyMode': true,
            'data.settingsForm.autoArchive': true,
            'data.settingsForm.autoConsolidate': false,
          },
        },
      },
    )
    assert.equal(savedSettings[0].type, 'patch')
    assert.equal(emptyStore.getSettings().auto_archive, true)

    const addErr = panels.get('study-memory').actions['add-mistake'](
      {},
      {
        locale: 'zh-CN',
        value: { values: { 'data.mistakeForm.title': '忽视定义域', 'data.mistakeForm.subject': 'math', 'data.mistakeForm.detail': '先求定义域再解' } },
      },
    )
    assert.equal(addErr[0].type, 'refresh')
    const store = createStudyStore({ rootDir: dir })
    const addedItem = store.listMistakes({ status: 'active' }).find((m) => m.title === '忽视定义域')
    assert.ok(addedItem)
    const resolved = panels.get('study-memory').actions['resolve-mistake']({}, { locale: 'zh-CN', value: { id: addedItem.id } })
    assert.equal(resolved[0].type, 'refresh')
    assert.equal(store.listMistakes({ status: 'active' }).some((m) => m.id === addedItem.id), false)

    // 4. Empty vocab panel opens full wordbook selector (no batch picker).
    const vocEmptyView = panels.get('anki-vocab').view({ sessionId: 's1' }, { locale: 'zh-CN', features: ['files'] })
    assert.equal(vocEmptyView.v, 2)
    assert.equal(vocEmptyView.accent, 'app')
    const emptyJson = JSON.stringify(vocEmptyView)
    assert.equal(emptyJson.includes('"chips"'), true)
    assert.equal(emptyJson.includes('packForm.batch'), false)
    assert.equal(emptyJson.includes('"primary"'), false)

    // 5. Import full wordbook (daily_work = 2,000 words) -> flashcard front -> flip -> 2x2 ratings & collapsible tools.
    const loaded = panels.get('anki-vocab').actions['load-pack'](
      { sessionId: 's1' },
      { locale: 'zh-CN', value: { values: { 'data.packForm.pack': 'daily_work' } } },
    )
    assert.equal(loaded[0].type, 'refresh')
    assert.equal(store.getStats().vocabCount, 2000)

    const frontView = panels.get('anki-vocab').view({ sessionId: 's1' }, { locale: 'zh-CN', features: ['files'] })
    assert.equal(JSON.stringify(frontView).includes('reveal-card'), true)
    assert.equal(JSON.stringify(frontView).includes('card-good'), false)

    panels.get('anki-vocab').actions['reveal-card']({ sessionId: 's1' }, { locale: 'zh-CN' })
    const backView = panels.get('anki-vocab').view({ sessionId: 's1' }, { locale: 'zh-CN', features: ['files'] })
    const backJson = JSON.stringify(backView)
    assert.equal(backJson.includes('card-again'), true)
    assert.equal(backJson.includes('card-hard'), true)
    assert.equal(backJson.includes('card-good'), true)
    assert.equal(backJson.includes('card-easy'), true)
    assert.equal(backJson.includes('card-flag-rewrite'), true)
    assert.equal(backJson.includes('ask-ai-mnemonic'), true)
    assert.equal(backJson.includes('reset-word-progress'), true)
    assert.equal(backJson.includes('edit-mnemonic'), true)
    assert.equal(backJson.includes('toggle-style-sample'), true)
    assert.equal(backJson.includes('cardIntervals'), false)
    // Verify rating buttons are split into two 2-item side-by-side rows and utility tools are collapsed.
    const cardsTab = backView.children[0].items[0].children
    const actionRows = cardsTab.filter((n) => n.type === 'actions')
    assert.equal(actionRows.length, 2)
    assert.equal(actionRows[0].items.length, 2)
    assert.equal(actionRows[1].items.length, 2)
    assert.match(actionRows[0].items[0].label, /忘了 /)
    assert.match(actionRows[1].items[0].label, /认识 /)
    assert.equal(actionRows[0].items[0].label.includes('·'), false)
    // 翻面后「换个助记」和「让AI帮记」必须一级直达，无需展开折叠区
    const cardStack = cardsTab.find((n) => n.type === 'stack' && n.style?.card === 'tinted')
    const directHookRow = cardStack.children.find((n) => n.type === 'actions')
    assert.ok(directHookRow, 'flip back card should expose direct hook actions')
    assert.equal(directHookRow.items.some((i) => i.action === 'card-flag-rewrite'), true)
    assert.equal(directHookRow.items.some((i) => i.action === 'ask-ai-mnemonic'), true)
    const toolsCollapse = cardsTab.find((n) => n.type === 'collapsible')
    assert.ok(toolsCollapse && toolsCollapse.expanded === false)
    const toolsJson = JSON.stringify(toolsCollapse)
    assert.equal(toolsJson.includes('🚩'), false)
    assert.equal(toolsJson.includes('★'), false)

    const askRes = panels.get('anki-vocab').actions['ask-ai-mnemonic']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.ok(typeof askRes.insert === 'string' && askRes.insert.includes('study_vocab'))

    // Inline hook edit & style sample toggle
    const edited = panels.get('anki-vocab').actions['edit-mnemonic'](
      { sessionId: 's1' },
      { locale: 'zh-CN', value: { values: { 'data.editHookForm.mnemonic': '自写拆解示例：拼写挂钩含义很清晰' } } },
    )
    assert.equal(edited[0].type, 'refresh')
    const stylePinned = panels.get('anki-vocab').actions['toggle-style-sample']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(stylePinned[0].type, 'refresh')
    assert.equal(store.getStyleSamples(4).length >= 1, true)

    // Save local FSRS pacing settings (adaptive MPC v3.1 + budget chips + toggle off to fixed mode)
    const mpcSaved = panels.get('anki-vocab').actions['save-fsrs-settings'](
      { sessionId: 's1' },
      {
        locale: 'zh-CN',
        value: {
          values: {
            'data.fsrsForm.adaptivePacing': true,
            'data.fsrsForm.dailyBudgetMinutes': '20',
            'data.fsrsForm.dailyNewLimit': '15',
            'data.fsrsForm.fsrsRetention': '0.85',
          },
        },
      },
    )
    assert.equal(mpcSaved[0].type, 'refresh')
    assert.equal(store.getSettings().adaptive_pacing, true)
    assert.equal(store.getSettings().daily_budget_minutes, 20)
    assert.equal(store.getSettings().daily_new_limit, 15)
    assert.equal(store.getSettings().fsrs_retention, 0.85)
    const mpcData = vocabPanelData(store, 'zh-CN', { revealed: false })
    assert.equal(mpcData.fsrsForm.adaptivePacing, true)
    assert.equal(mpcData.fsrsForm.dailyBudgetMinutes, '20')
    assert.match(mpcData.adaptiveStatusLine, /阻尼 α=/)
    assert.match(mpcData.tomorrowPreviewLine, /明日预告/)

    const fsrsSaved = panels.get('anki-vocab').actions['save-fsrs-settings'](
      { sessionId: 's1' },
      {
        locale: 'zh-CN',
        value: {
          values: {
            'data.fsrsForm.adaptivePacing': false,
            'data.fsrsForm.dailyNewLimit': '10',
            'data.fsrsForm.fsrsRetention': '0.95',
          },
        },
      },
    )
    assert.equal(fsrsSaved[0].type, 'refresh')
    assert.equal(store.getSettings().adaptive_pacing, false)
    assert.equal(store.getSettings().daily_new_limit, 10)
    assert.equal(store.getSettings().fsrs_retention, 0.95)

    const rGood = panels.get('anki-vocab').actions['card-again']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.deepEqual(rGood, [{ type: 'refresh', id: 'anki-vocab' }])
    const rHard = panels.get('anki-vocab').actions['card-hard']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.deepEqual(rHard, [{ type: 'refresh', id: 'anki-vocab' }])
    const rPass = panels.get('anki-vocab').actions['card-good']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.deepEqual(rPass, [{ type: 'refresh', id: 'anki-vocab' }])
    const rEasy = panels.get('anki-vocab').actions['card-easy']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.deepEqual(rEasy, [{ type: 'refresh', id: 'anki-vocab' }])

    // Undo restores the last reviewed card immediately (toast may be throttled right after prior action)
    const undone = panels.get('anki-vocab').actions['undo-review']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(undone[0].type, 'refresh')
    if (undone[1]) assert.match(undone[1].text, /已撤回/)

    // Boost +10 daily new quota
    const boosted = panels.get('anki-vocab').actions['boost-new-quota']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(boosted[0].type, 'refresh')
    assert.equal(store.getVocabProgress().effectiveNewLimit, 20)

    // 5b. Search, paging, and delete-word / reset-word-progress
    const nextPg = panels.get('anki-vocab').actions['vocab-next-page']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(nextPg.type, 'patch')
    const prevPg = panels.get('anki-vocab').actions['vocab-prev-page']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(prevPg.type, 'patch')
    const searched = panels.get('anki-vocab').actions['search-vocab'](
      { sessionId: 's1' },
      { locale: 'zh-CN', value: { values: { 'data.searchForm.query': '', 'data.searchForm.filter': 'mastered' } } },
    )
    assert.equal(searched.type, 'patch')
    assert.equal(searched.data.wordItems.length >= 1, true)

    const resetRes = panels.get('anki-vocab').actions['reset-word-progress']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(resetRes[0].type, 'refresh')
    if (resetRes[1]) assert.match(resetRes[1].text, /已重置进度/)

    // 6. Manual add-word form (non-English concept) + delete-word
    const addWord = panels.get('anki-vocab').actions['add-word'](
      { sessionId: 's1' },
      { locale: 'zh-CN', value: { values: { 'data.addWordForm.word': 'エフェメラル', 'data.addWordForm.meaning': '短暂的', 'data.addWordForm.mnemonic': '片假名联想' } } },
    )
    assert.equal(addWord[0].type, 'refresh')
    assert.equal(store.listVocab({ limit: 5000 }).words.some((w) => w.word === 'エフェメラル'), true)
    const deleted = panels.get('anki-vocab').actions['delete-word']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(deleted[0].type, 'refresh')
    assert.equal(store.listVocab({ limit: 5000 }).words.some((w) => w.word === 'エフェメラル'), false)

    // 6b. Export TSV file + full JSON backup straight to configured Download dir & save custom Anki path
    const exportedFile = panels.get('anki-vocab').actions['export-tsv-file']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.match(exportedFile.toast, /已导出/)
    assert.match(readFileSync(join(dir, 'dsh-go-study-anki.tsv'), 'utf8'), /^#separator:tab/m)

    const backupOut = panels.get('study-memory').actions['backup-data']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.match(backupOut.toast, /已备份到下载目录/)

    // 6c. Full profile display (>600 chars, no truncation), mis-tap delete actions, and author feedback
    const longProfile = [
      '### 最近在学什么',
      '最近一直在系统梳理考研高数与英语阅读词汇。'.repeat(12),
      '### 最常踩的错因',
      '换元积分时偶尔漏改上下限，概率题分母需要再确认。'.repeat(12),
    ].join('\n')
    store.saveDailyReview({
      contextText: longProfile,
      dailyText: longProfile,
      processedRecordIds: [],
      dayKey: '2026-12-23',
    })
    const memFullView = memoryPanelView(store, {}, { locale: 'zh-CN', features: ['files'] })
    assert.deepEqual(memFullView.children[1].items.map((it) => it.label), ['错因本', '记忆', '设置'])
    const profileTabJson = JSON.stringify(memFullView.children[1].items[1])
    assert.equal(profileTabJson.includes('最近在学什么'), true)
    assert.equal(profileTabJson.includes('最常踩的错因'), true)
    assert.equal(profileTabJson.includes('…'), false)
    assert.equal(profileTabJson.includes('概率题分母需要再确认。'), true)
    assert.equal(profileTabJson.includes('data.recordItems'), true)

    // Mis-tap mistake decrement / delete & record delete
    const mist1 = store.addOrBumpMistake({ title: '手滑错因测试', detail: '误点了两次' }).mistake
    store.addOrBumpMistake({ title: '手滑错因测试', detail: '误点了两次' })
    const decRes = panels.get('study-memory').actions['decrement-mistake']({}, { locale: 'zh-CN', value: { id: mist1.id } })
    assert.equal(decRes[0].type, 'refresh')
    assert.equal(store.listMistakes({ status: 'active' }).find((m) => m.id === mist1.id).count, 1)
    const delMistRes = panels.get('study-memory').actions['delete-mistake']({}, { locale: 'zh-CN', value: { id: mist1.id } })
    assert.equal(delMistRes[0].type, 'refresh')
    assert.equal(store.listMistakes({ status: 'active' }).some((m) => m.id === mist1.id), false)

    const recToDel = store.addRecord({ summary: '手滑保存的一条临时记录' }).record
    const delRecRes = panels.get('study-memory').actions['delete-record']({}, { locale: 'zh-CN', value: { id: recToDel.record_id } })
    assert.equal(delRecRes[0].type, 'patch')
    assert.equal(store.listRecords().some((r) => r.record_id === recToDel.record_id), false)

    // Author feedback (GitHub Issue pre-filled URL + copy-only channel, no private study content)
    const fbGit = panels.get('study-memory').actions['submit-feedback-github'](
      {},
      {
        locale: 'zh-CN',
        value: { values: { 'data.feedbackForm.kind': 'bug', 'data.feedbackForm.channel': 'github', 'data.feedbackForm.detail': '换助记第二次提示未完成', 'data.feedbackForm.includeDiag': true } },
      },
    )
    assert.equal(fbGit[0].type, 'copy')
    assert.equal(fbGit[1].type, 'link')
    assert.match(fbGit[1].url, /^https:\/\/github\.com\/wysking\/postgrad-study-engine\/issues\/new\?/)
    assert.equal(fbGit[0].text.includes('dsh-go-study v0.6.0'), true)
    assert.equal(fbGit[0].text.includes('概率题分母需要再确认'), false)

    const fbCopyChannel = panels.get('study-memory').actions['submit-feedback-github'](
      {},
      {
        locale: 'zh-CN',
        value: { values: { 'data.feedbackForm.kind': 'vocab', 'data.feedbackForm.channel': 'copy', 'data.feedbackForm.detail': '某个词释义漏了一个常用义项', 'data.feedbackForm.includeDiag': true } },
      },
    )
    assert.equal(fbCopyChannel.some((e) => e.type === 'link'), false)
    assert.equal(fbCopyChannel[0].type, 'copy')
    assert.equal(fbCopyChannel[0].text.includes('某个词释义漏了一个常用义项'), true)
    assert.equal(fbCopyChannel[0].text.includes('dsh-go-study v0.6.0'), true)

    const fbCopy = panels.get('study-memory').actions['copy-feedback'](
      {},
      { locale: 'zh-CN', value: { values: { 'data.feedbackForm.kind': 'feature', 'data.feedbackForm.detail': '希望加生词分类', 'data.feedbackForm.includeDiag': false } } },
    )
    assert.equal(fbCopy[0].type, 'copy')
    assert.equal(fbCopy[0].text.includes('希望加生词分类'), true)
    assert.equal(fbCopy[0].text.includes('node:'), false)

    const savedAnkiPath = panels.get('anki-vocab').actions['save-anki-path'](
      { sessionId: 's1' },
      { locale: 'zh-CN', value: { values: { 'data.ankiPathForm.path': autoAnkiPath } } },
    )
    assert.equal(savedAnkiPath[0].type, 'patch')
    assert.equal(store.getSettings().anki_custom_path, autoAnkiPath)

    // 7. One-tap AnkiDroid auto-scan & incremental sync on file change
    const sync1 = panels.get('anki-vocab').actions['sync-anki']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(sync1[0].type, 'refresh')
    assert.equal(store.listVocab({ limit: 5000 }).words.some((w) => w.word === 'pragmatic'), true)
    assert.equal(JSON.stringify(sync1).includes('HIDDEN_HOOK'), false)

    const syncSame = panels.get('anki-vocab').actions['sync-anki']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.match(syncSame.toast, /最新/)

    makeTinyAnkiDb(autoAnkiPath, 'lucid', 1)
    const future = new Date(Date.now() + 60_000)
    utimesSync(autoAnkiPath, future, future)
    const sync2 = panels.get('anki-vocab').actions['sync-anki']({ sessionId: 's1' }, { locale: 'zh-CN' })
    assert.equal(sync2[0].type, 'refresh')
    assert.equal(store.listVocab({ limit: 5000 }).words.some((w) => w.word === 'lucid'), true)

    // 8. Pick file callback fallback still reads & strips Private_Hook
    const pickRes = panels.get('anki-vocab').actions['anki-selected'](
      { sessionId: 's1' },
      { locale: 'zh-CN', value: { status: 'selected', files: [{ handle: 'h-colpkg', name: 'backup.colpkg' }] } },
    )
    assert.equal(Array.isArray(pickRes), true)
    assert.equal(JSON.stringify(pickRes).includes('HIDDEN_HOOK'), false)

    // 9. Strip & byte budgets + legacy v1 fallback + zero primary buttons
    assert.ok(buildStripData(store.getStats(), 'zh-CN').text.length <= 24)
    assert.ok(buildStripData(store.getStats(), 'en-US').text.length <= 24)
    const memPop = memoryPanelView(store, {}, { locale: 'zh-CN', features: ['files'] })
    const vocPop = vocabPanelView(store, {}, { locale: 'zh-CN', features: ['files'] })
    assert.equal(JSON.stringify(memPop).includes('"primary"'), false)
    assert.equal(JSON.stringify(vocPop).includes('"primary"'), false)
    assert.ok(Buffer.byteLength(JSON.stringify(memPop), 'utf8') < 32 * 1024)
    assert.ok(Buffer.byteLength(JSON.stringify(memoryPanelData(store, 'zh-CN')), 'utf8') < 32 * 1024)
    assert.ok(Buffer.byteLength(JSON.stringify(vocPop), 'utf8') < 32 * 1024)
    assert.ok(Buffer.byteLength(JSON.stringify(vocabPanelData(store, 'zh-CN', { revealed: true })), 'utf8') < 32 * 1024)

    const memLegacy = memoryPanelView(store, {}, { locale: 'zh-CN', components: ['stack', 'row', 'text'] })
    const vocLegacy = vocabPanelView(store, {}, { locale: 'zh-CN', components: ['stack', 'row', 'text'] })
    assert.equal(memLegacy.v, undefined)
    assert.equal(vocLegacy.v, undefined)

    // 10. Auto-archiver defaults OFF, pre-filters chatter/code locally (0 LLM calls), strips reasoningEffort.
    assert.equal(
      looksLikeStudyDialogue([{ role: 'user', text: '今天天气真不错，周末打算去郊区爬山吃火锅呢' }]),
      false,
    )
    assert.equal(
      looksLikeStudyDialogue([
        { role: 'user', text: '帮我修个 bug' },
        { role: 'assistant', text: '```js\nconst a = 1\nconsole.log(a)\n```' },
      ]),
      false,
    )
    assert.equal(
      looksLikeStudyDialogue([
        { role: 'user', text: '这道概率题条件概率我算反了，帮我看看错因' },
        { role: 'assistant', text: '分母应该是已知事件 B 的概率。' },
      ]),
      true,
    )

    const archiveEvents = [
      { type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: '这道概率题条件概率我算反了' }] } },
      { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '分母应该是已知事件 B 的概率，而不是 A。' }] } } },
    ]
    assert.equal(
      hasStudyRememberCall([{ type: 'tool/call', data: { name: 'study_remember' } }]),
      true,
    )
    const disabledArchiver = createAutoArchiver(store, {}, () => false, { debounceMs: 5 })
    const disabledRes = await disabledArchiver.archiveSession({ id: 'sess-off', snapshotEvents: () => archiveEvents })
    assert.equal(disabledRes.status, 'disabled')
    disabledArchiver.dispose()

    const archiver = createAutoArchiver(store, {}, () => true, { debounceMs: 5 })
    let chatterCalls = 0
    const fakeChatterRoute = {
      provider: 'mock',
      model: 'mock-flash',
      llm: {
        prepareCall: async () => {
          chatterCalls += 1
          return makeFakeRoute('{"relevant":false}').llm.prepareCall()
        },
      },
    }
    const fakeChatterSession = {
      id: 'sess-chatter',
      snapshotEvents: () => [
        { type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: '今天北京天气怎么样，明天会下雨吗？' }] } },
        { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '今天晴朗微风，适合出门散步，预计不会下雨。' }] } } },
      ],
    }
    const beforeMistakes = store.getStats().activeMistakes
    const chatterRes = await archiver.archiveSession(fakeChatterSession, {
      route: fakeChatterRoute,
    })
    assert.equal(chatterRes.status, 'skipped_non_study')
    assert.equal(chatterCalls, 0)
    assert.equal(store.getStats().activeMistakes, beforeMistakes)

    const archiveArgs = []
    const fakeStudyRoute = {
      provider: 'mock',
      model: 'mock-flash',
      reasoningEffort: 'high',
      llm: {
        prepareCall: async (args) => {
          archiveArgs.push(args)
          return makeFakeRoute(
            '{"relevant":true,"record":{"topic":"条件概率","subject":"math","summary":"条件概率分母取错，纠正后理解"},"mistakes":[{"title":"条件概率分母写反","detail":"P(A|B) 分母是 P(B)","subject":"math"}],"words":[{"word":"conditional","meaning":"条件的","mnemonic":"con + dition 条件"}]}',
          ).llm.prepareCall()
        },
      },
    }
    const fakeStudySession = { id: 'sess-study', snapshotEvents: () => archiveEvents }
    const studyRes = await archiver.archiveSession(fakeStudySession, {
      route: fakeStudyRoute,
    })
    assert.equal(studyRes.status, 'archived')
    assert.equal(studyRes.addedMistakes, 1)
    assert.equal(studyRes.addedWords, 1)
    assert.equal(archiveArgs.length, 1)
    assert.equal('reasoningEffort' in archiveArgs[0], false)
    assert.equal(store.getSessionArchiveSeq('sess-study'), 2)

    // Repeat call with unchanged seq should return empty (no duplicate LLM call).
    const repeatRes = await archiver.archiveSession(fakeStudySession, {
      route: makeFakeRoute('{"relevant":true}'),
    })
    assert.equal(repeatRes.status, 'empty')
    archiver.dispose()

    // 11. sync-anki MUST NEVER emit pickFile when no deck is found; gives inline diagnostic instead.
    const isolatedDir = mkdtempSync(join(tmpdir(), 'dsh-go-study-noscan-'))
    try {
      const isoActions = new Map()
      const isoPanels = new Map()
      const isoCtx = makeMockCtx({
        tools: { register: () => () => {} },
        dshGo: {
          on: (id, fn) => isoActions.set(id, fn),
          panel: (id, def) => isoPanels.set(id, def),
          strip: () => () => {},
          readPickedFile: () => Buffer.alloc(0),
        },
      })
      mod.apply(isoCtx, {
        storeRoot: isolatedDir,
        autoConsolidate: false,
        ankiScanConfig: { storageRoots: [join(isolatedDir, 'none')], directPaths: [], scanDirs: [] },
      })
      const noDeckSync = isoPanels.get('anki-vocab').actions['sync-anki']({ sessionId: 's2' }, { locale: 'zh-CN' })
      assert.equal(Array.isArray(noDeckSync), true)
      assert.equal(noDeckSync.some((e) => e.type === 'pickFile'), false)
      assert.match(noDeckSync.find((e) => e.type === 'toast').text, /访问手机文件/)
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }

    for (const cleanup of ctx.effects) cleanup()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('toast throttling suppresses rapid duplicates and enforces protocol copy/url/toast length limits', async () => {
  ensureToolsStub()
  const mod = await import(pathToFileURL(join(PLUGIN_ROOT, 'lib/index.mjs')).href)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-throttle-'))
  let fakeNow = 10_000
  try {
    const panels = new Map()
    const ctx = makeMockCtx({
      tools: { register: () => () => {} },
      dshGo: {
        on: () => {},
        panel: (id, def) => panels.set(id, def),
        strip: () => () => {},
        readPickedFile: () => Buffer.alloc(0),
      },
    })
    mod.apply(ctx, {
      storeRoot: dir,
      toastCooldownMs: 4500,
      nowMs: () => fakeNow,
      tsvExportDirs: [join(dir, 'nonexistent-dl')],
    })

    const store = createStudyStore({ rootDir: dir })
    const m1 = store.addOrBumpMistake({ title: '三角换元忘改上限' }).mistake
    const m2 = store.addOrBumpMistake({ title: '矩阵求逆符号算反' }).mistake
    const m3 = store.addOrBumpMistake({ title: '英语长难句主谓混淆' }).mistake

    // First delete emits refresh + toast; rapid second omits toast; after cooldown emits toast again.
    const d1 = panels.get('study-memory').actions['delete-mistake']({}, { locale: 'zh-CN', value: { id: m1.id } })
    assert.equal(d1.length, 2)
    assert.equal(d1[1].type, 'toast')
    assert.ok(d1[1].text.length <= 40)

    fakeNow += 1000
    const d2 = panels.get('study-memory').actions['delete-mistake']({}, { locale: 'zh-CN', value: { id: m2.id } })
    assert.deepEqual(d2, [{ type: 'refresh', id: 'study-memory' }])

    fakeNow += 5000
    const d3 = panels.get('study-memory').actions['delete-mistake']({}, { locale: 'zh-CN', value: { id: m3.id } })
    assert.equal(d3.length, 2)
    assert.equal(d3[1].type, 'toast')

    // Rapid toggle-flag throttles on anki-vocab channel independently.
    store.upsertWord({ word: 'alpha', meaning: '第一' })
    store.upsertWord({ word: 'beta', meaning: '第二' })
    const f1 = panels.get('anki-vocab').actions['toggle-flag']({ sessionId: 's1' }, { locale: 'zh-CN', value: { word: 'alpha' } })
    assert.equal(f1.length, 2)
    assert.equal(f1[1].type, 'toast')
    fakeNow += 500
    const f2 = panels.get('anki-vocab').actions['toggle-flag']({ sessionId: 's1' }, { locale: 'zh-CN', value: { word: 'beta' } })
    assert.equal(f2.length, 1)
    assert.equal(f2[0].type, 'patch')

    // Long feedback detail still yields a compliant GitHub URL <= 2000 chars.
    const fb = panels.get('study-memory').actions['submit-feedback-github'](
      {},
      {
        locale: 'zh-CN',
        value: {
          values: {
            'data.feedbackForm.kind': 'bug',
            'data.feedbackForm.channel': 'github',
            'data.feedbackForm.detail': '复现步骤'.repeat(300),
            'data.feedbackForm.includeDiag': true,
          },
        },
      },
    )
    assert.equal(fb[1].type, 'link')
    assert.ok(fb[1].url.length <= 2000, `URL too long: ${fb[1].url.length}`)

    // Huge markdown summary is capped at <= 8000 chars on clipboard copy.
    for (let i = 0; i < 60; i += 1) {
      store.addRecord({ summary: `长学习记录第${i}条：`.repeat(12) })
    }
    const sum = panels.get('study-memory').actions['copy-summary']({}, { locale: 'zh-CN' })
    assert.equal(sum[0].type, 'copy')
    assert.ok(sum[0].text.length <= 8000, `copy-summary too long: ${sum[0].text.length}`)
    assert.ok(sum[1].text.length <= 40)

    // Oversized JSON backup without Download dir emits toast instead of violating 8000 copy limit.
    store.importWordPack('postgrad', getWordPack('postgrad').words)
    const bak = panels.get('study-memory').actions['backup-data']({}, { locale: 'zh-CN' })
    assert.equal(bak.toast !== undefined, true)
    assert.ok(bak.toast.length <= 40)

    for (const cleanup of ctx.effects) cleanup()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('all panel views and tool cards stay within DSH Go v2 schema budgets under heavy load', () => {
  const ALLOWED_ICONS = new Set([
    'bolt', 'star', 'sparkle', 'heart', 'flag', 'bookmark', 'pin', 'bell', 'clock', 'alarm',
    'calendar', 'todo', 'note', 'document', 'folder', 'search', 'code', 'terminal', 'globe', 'chart',
    'lightbulb', 'book', 'puzzle', 'robot', 'chat', 'mail', 'translate', 'image', 'camera', 'mic',
    'link', 'summary', 'wrench', 'bug', 'travel', 'school', 'home', 'play', 'refresh', 'archive',
    'team', 'wallet', 'palette', 'coin', 'money', 'speaker', 'read', 'copy', 'quote', 'share',
    'edit', 'write', 'save', 'paste', 'add', 'remove', 'delete', 'clear', 'fork', 'regenerate',
    'reply', 'select-text', 'qr', 'download', 'downloads', 'external', 'info', 'warning', 'check',
    'done', 'success', 'error', 'question', 'pending', 'running', 'tip', 'list', 'table', 'panel',
    'sidebar', 'menu', 'more', 'expand', 'collapse', 'file', 'folder-open', 'workspace', 'storage',
    'pdf', 'zip', 'slides', 'article', 'text', 'diff', 'gallery', 'audio', 'music', 'video',
    'video-file', 'play-video', 'pause', 'stop', 'replay', 'generate-image', 'generate-video',
    'diagram', 'plugin', 'bot', 'agent', 'skill', 'model', 'tool', 'workflow', 'goal', 'plan', 'job',
    'automation', 'command', 'trajectory', 'web', 'web-search', 'browser', 'history', 'time',
    'today', 'timezone', 'schedule', 'repeat', 'reminder', 'user', 'account', 'group', 'chats',
    'mention', 'invite', 'announcement', 'reaction', 'poll', 'notification', 'send', 'community',
    'forum', 'feedback', 'wechat', 'qq', 'telegram', 'discord', 'phone', 'computer', 'cloud',
    'server', 'power', 'restart', 'retry', 'theme', 'color', 'text-size', 'pet', 'featured', 'badge',
    'favorite', 'settings',
  ])

  const checkTree = (label, tree, budget) => {
    const raw = JSON.stringify(tree)
    const bytes = Buffer.byteLength(raw, 'utf8')
    assert.ok(bytes <= budget.maxBytes, `${label} bytes ${bytes} > ${budget.maxBytes}`)
    let nodes = 0
    let maxDepth = 0
    let maxChildren = 0
    const binds = new Set()

    const walk = (node, depth) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth)
        return
      }
      if (typeof node.type === 'string') {
        nodes += 1
        maxDepth = Math.max(maxDepth, depth)
        if (typeof node.icon === 'string') {
          assert.ok(ALLOWED_ICONS.has(node.icon), `${label} unknown icon: ${node.icon}`)
        }
        if (typeof node.text === 'string') {
          assert.ok(node.text.length <= 2000, `${label} text length ${node.text.length} > 2000`)
        }
        if (typeof node.bind === 'string') {
          assert.equal(binds.has(node.bind), false, `${label} duplicate bind: ${node.bind}`)
          binds.add(node.bind)
        }
        if (node.type === 'actions' && Array.isArray(node.items)) {
          assert.ok(node.items.length <= 4, `${label} actions items ${node.items.length} > 4`)
          let primaryCount = 0
          for (const it of node.items) {
            if (it.icon) assert.ok(ALLOWED_ICONS.has(it.icon), `${label} unknown action icon: ${it.icon}`)
            if (it.style) assert.ok(it.style === 'primary' || it.style === 'plain', `${label} invalid action style: ${it.style}`)
            if (it.style === 'primary') primaryCount += 1
          }
          assert.ok(primaryCount <= 1, `${label} primary actions ${primaryCount} > 1`)
        }
        if (Array.isArray(node.children)) {
          maxChildren = Math.max(maxChildren, node.children.length)
          for (const ch of node.children) walk(ch, depth + 1)
          return
        }
        if (node.type === 'tabs' || node.type === 'accordion') {
          for (const it of node.items || []) {
            if (Array.isArray(it.children)) {
              maxChildren = Math.max(maxChildren, it.children.length)
              for (const ch of it.children) walk(ch, depth + 1)
            }
          }
          return
        }
      }
    }
    walk(tree, 1)
    assert.ok(nodes <= budget.maxNodes, `${label} nodes ${nodes} > ${budget.maxNodes}`)
    assert.ok(maxDepth <= budget.maxDepth, `${label} depth ${maxDepth} > ${budget.maxDepth}`)
    assert.ok(maxChildren <= budget.maxChildren, `${label} maxChildren ${maxChildren} > ${budget.maxChildren}`)
  }

  const panelBudget = { maxBytes: 32768, maxNodes: 120, maxDepth: 8, maxChildren: 32 }
  const cardBudget = { maxBytes: 8192, maxNodes: 40, maxDepth: 6, maxChildren: 16 }
  const caps = { locale: 'zh-CN', features: ['files'] }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-budget-'))
  try {
    const store = createStudyStore({ rootDir: dir })
    checkTree('mem-empty', memoryPanelView(store, {}, caps), panelBudget)
    checkTree('voc-empty', vocabPanelView(store, {}, caps, {}), panelBudget)

    // Heavy load: 5,032 postgrad words, 25 mistakes, 25 records, 1,500-char profile
    store.importWordPack('postgrad', getWordPack('postgrad').words)
    for (let i = 0; i < 25; i += 1) {
      store.addOrBumpMistake({ title: `重载错因标题${i}`, detail: '详细避坑要点说明', subject: '数学' })
      store.addOrBumpMistake({ title: `重载错因标题${i}` })
      store.addRecord({ summary: `第${i}条重载学习记录摘要内容`, topic: '刷题复盘', subject_label: '考研' })
    }
    store.saveDailyReview({
      contextText: `### 最近在学什么\n${'考研数学与英语核心词汇持续推进中。'.repeat(25)}\n### 最常踩的错因\n${'换元积分上下限遗漏需要反复核查。'.repeat(25)}`,
      dailyText: '# 日报',
      processedRecordIds: [],
      dayKey: '2026-12-23',
    })
    checkTree('mem-heavy', memoryPanelView(store, {}, caps), panelBudget)
    checkTree('voc-front', vocabPanelView(store, {}, caps, { revealed: false }), panelBudget)
    checkTree('voc-back', vocabPanelView(store, {}, caps, { revealed: true }), panelBudget)

    // Tool cards
    checkTree('card-remember', rememberToolCard({ ok: true, kind: 'mistake', headline: '已记错因', detail: '注意边界条件' }), cardBudget)
    checkTree(
      'card-recall',
      recallToolCard({
        stats: { records: 25, activeMistakes: 25, vocabCount: 5032 },
        mistakes: [{ title: '换元漏改上下限', subject: 'math', count: 3 }],
      }),
      cardBudget,
    )
    checkTree(
      'card-vocab',
      vocabToolCard({
        headline: '重点难词',
        message: '挑出 3 个重点词',
        words: [{ word: 'alternative', meaning: '备选方案', mnemonic: '谐音联想', flagged: true, lapses: 2 }],
      }),
      cardBudget,
    )

    // Today done view
    store.updateSettings({ daily_new_limit: 1, adaptive_pacing: false })
    const firstWord = store.getFlashcardQueue().current.word
    store.reviewWord(firstWord, 'good')
    checkTree('voc-done', vocabPanelView(store, {}, caps, { revealed: false }), panelBudget)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('two-step Yes/No delete confirmation and new study_remember kinds work end-to-end without popups', async () => {
  ensureToolsStub()
  const mod = await import(pathToFileURL(join(PLUGIN_ROOT, 'lib/index.mjs')).href)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-go-study-confirm-'))
  try {
    const tools = new Map()
    const actions = new Map()
    const panels = new Map()
    const ctx = makeMockCtx({
      tools: { register: (def) => { tools.set(def.name, def); return () => {} } },
      dshGo: {
        on: (id, fn) => actions.set(id, fn),
        panel: (id, def) => panels.set(id, def),
        strip: () => () => {},
        readPickedFile: () => Buffer.alloc(0),
      },
    })
    mod.apply(ctx, { storeRoot: dir })
    const store = createStudyStore({ rootDir: dir })

    // Clean guard rejects junk long-press message
    const junk = actions.get('save-mistake')({ message: '待梳理错因' }, { locale: 'zh-CN' })
    assert.match(junk.toast, /不像|占位|系统/)
    assert.equal(store.getStats().activeMistakes, 0)

    // study_remember: mistake -> handoff -> mistake_review (independent_pass)
    const remember = tools.get('study_remember')
    const rErr = await remember.execute({
      kind: 'mistake',
      name: '洛必达前提漏检',
      description: '没先确认是不是 0/0 型',
      category: '条件漏看',
      check_cue: '先代入看型态再求导',
      subject: '数学',
    })
    assert.equal(rErr.ok, true)
    assert.ok(rErr.id)

    const rHo = await remember.execute({
      kind: 'handoff',
      name: '洛必达法则',
      subject: '数学',
      stuck_at: '总是直接分子分母求导',
      breakthrough: '口诀“先查型再动刀”一下记住',
      description: '已理清前置条件',
    })
    assert.equal(rHo.ok, true)
    assert.equal(store.listHandoffs(3).length, 1)

    const rRev = await remember.execute({
      kind: 'mistake_review',
      matched_mistake_id: rErr.id,
      outcome: 'independent_pass',
      description: '独立答对变式题',
    })
    assert.equal(rRev.ok, true)
    assert.match(rRev.headline, /独立通过/)
    assert.equal(store.listMistakes({ status: 'tracking' }).length, 1)

    // Add an active mistake and test two-step Yes/No delete confirmation
    const m = store.addOrBumpMistake({ title: '三角恒等符号写反', subject: '数学' }).mistake
    const memPanel = panels.get('study-memory')

    // Step 1: request delete -> MUST NOT delete yet, shows Yes/No confirmation
    memPanel.actions['request-delete-mistake']({ sessionId: 's1' }, { locale: 'zh-CN', value: { id: m.id } })
    assert.equal(store.listMistakes({ status: 'active' }).length, 1)
    const confirmViewJson = JSON.stringify(memPanel.view({ sessionId: 's1' }, { locale: 'zh-CN', features: ['files'] }))
    assert.equal(confirmViewJson.includes('confirm-delete-mistake'), true)
    assert.equal(confirmViewJson.includes('cancel-delete-mistake'), true)
    assert.equal(confirmViewJson.includes('是，确认删除'), true)
    assert.equal(confirmViewJson.includes('否，保留'), true)

    // Step 2a: cancel -> keeps item
    memPanel.actions['cancel-delete-mistake']({ sessionId: 's1' }, { locale: 'zh-CN', value: { id: m.id } })
    assert.equal(store.listMistakes({ status: 'active' }).length, 1)

    // Step 2b: request again -> confirm -> deletes cleanly
    memPanel.actions['request-delete-mistake']({ sessionId: 's1' }, { locale: 'zh-CN', value: { id: m.id } })
    memPanel.actions['confirm-delete-mistake']({ sessionId: 's1' }, { locale: 'zh-CN', value: { id: m.id } })
    assert.equal(store.listMistakes({ status: 'active' }).length, 0)

    // Tool cards for new kinds remain compact
    assert.equal(rememberToolCard({ ok: true, kind: 'mistake_review', headline: '独立通过', detail: '3天后复测' }).title, '已更新错因曲线')
    assert.equal(rememberToolCard({ ok: true, kind: 'handoff', headline: '已记下衔接', detail: '卡→通' }).title, '已记下衔接点')

    for (const cleanup of ctx.effects) cleanup()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
