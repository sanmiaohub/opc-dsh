import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const client = runInNewContext(`${source}\nopcClient`, { AbortController })()
const zh = text => text, en = (_, text) => text
const settings = { provider: 'P', model: 'M', limit: 10 }
const snap = { workspace: '/demo', evolution: { settings }, v2: { reviewArchives: false } }

test('旧空库保留真实原因，同时显示无变化与跳过，不猜测旧记录的跳过原因', () => {
  const last = { result: 'unchanged', calls: 0, total: 24, unchanged: 23, skipped: 1,
    message: '无新增可核验内容，未调用模型', at: 1, automatic: false }
  const text = client.reviewStatusText({}, last, zh)
  assert.match(text, /24 个会话.*23 项无变化.*跳过 1 个会话.*无新增可核验内容，未调用模型.*未消耗额度/)
  assert.doesNotMatch(text, /需迁移|无可用内容|部分会话已跳过/)
  assert.equal(client.manualResult(1, {}, last, zh).text, text)
  assert.match(client.reviewStatusText({}, last, en), /23 unchanged.*Chats skipped: 1.*No new verifiable material/)
})

test('区分会话和归档、跳过和未分析分片；仅线索不误报零产出', () => {
  const last = { result: 'unchanged', calls: 0, total: 9, archives: 3, unchanged: 2, skipped: 3,
    migrationRequired: 1, empty: 2, filtered: 5, processed: 5 }
  assert.match(client.reviewStatusText({}, last, zh), /6 个会话、3 份归档.*2 项无变化.*跳过 3 项.*1 个会话需迁移.*2 项无可用内容.*5 个分片未送模型分析.*不含可提取材料/)
  const done = { ...last, result: 'completed', calls: 2, cluesAdded: 4 }
  assert.match(client.reviewStatusText({}, done, zh), /新增 4 条待核验线索.*调用模型 2 次/)
  assert.equal(client.runSummary(done, en), 'Completed')
  assert.match(source, /clues = \[\].*snap\.v2\.runtime/)
  assert.match(source, /待核验线索（.*不会自动召回.*pending\.map.*pill\(labels\(t, category\)\), h\('p', null, text\)/s)
})

test('诊断显示十四项计数，不展示原始观测，零值和缺失值分开', () => {
  const keys = ['codeCalls', 'codeKept', 'codeBlockedPath', 'codeBlockedRule', 'codeBlockedProjection',
    'schemaCalls', 'schemaKept', 'schemaParseFailed', 'chunksWithEvidence', 'factsSkippedAtApply',
    'extractionCalls', 'verificationCalls', 'inputTokens', 'outputTokens']
  const counters = Object.fromEntries(keys.map((name, i) => [name, i]))
  for (const t of [zh, en]) {
    const lines = client.diagnosticLines({ ...counters, samples: 'private' }, t).join(' ')
    assert.deepEqual(lines.match(/\d+/g).map(Number), Object.values(counters))
    assert.doesNotMatch(lines, /private/)
    assert.match(client.diagnosticLines({}, t)[0], /—/)
    assert.equal(client.diagnosticLines(undefined, t).length, 0)
  }
})

test('回补要求显式确认并绑定已保存的模型和归档权限，线索按频次排列且决策仅提交 id', () => {
  assert.equal(client.reviewArgs(snap, 'backfill').confirm, false)
  assert.deepEqual({ ...client.reviewArgs(snap, 'backfill', { confirm: true }) },
    { expectedSettings: settings, expectedArchives: false, confirm: true })
  const list = [{ id: 'a', seenCount: 1 }, { id: 'b', seenCount: 4, status: 'pending' }, { id: 'c', seenCount: 9, status: 'ignored' }]
  assert.deepEqual(client.pendingClues(list), [list[1], list[0]])
  assert.equal(list[0].id, 'a')
  const reviews = source.slice(source.indexOf('function WorkspaceReviews'), source.indexOf('function Maintenance'))
  assert.match(reviews, /window\.confirm.*run\(backfill, 'backfill'/s)
  assert.match(reviews, /'confirmClue' : 'ignoreClue', \{ id: clue.id \}/)
  assert.match(reviews, /sources\.map.*s\.label/s)
})

test('归档与用户确认显示来源边界，失效证据标为待核对，未授权条目不出现在知识库', () => {
  const entry = (basis, proofs, freshness = 'current') => ({ status: 'active', category: 'business', freshness, verification: { basis, proofs } })
  const archive = entry('archive', [{ kind: 'archive', at: 1, label: 'design.md' }])
  const confirmed = entry('confirmed', [])
  const stale = entry('evidence', [{ kind: 'code' }], 'stale')
  const schema = entry('evidence', [{ kind: 'schema', at: 1 }])
  const items = [archive, confirmed, stale, schema]
  const view = client.libraryView([...items, { ...confirmed, category: 'api' }, { ...archive, category: 'data' },
    { ...stale, freshness: 'unavailable' }], {})
  assert.deepEqual(view.items, items)
  assert.equal(view.recheck, Infinity)
  for (const f of [archive, confirmed]) assert.match(client.verificationInfo(f, zh).badge, /未绑定实时代码/)
  for (const f of [stale, schema]) assert.match(client.verificationInfo(f, zh).badge, /待核对/)
})

test('归档单独授权，旧任务及无模型不得启用；确认范围与并发快照不混淆', () => {
  const selected = { ...settings, reviewArchives: true }
  assert.equal(client.settingsArgs(selected, true).reviewArchives, false)
  assert.equal(client.settingsArgs({ ...selected, model: '' }).reviewArchives, false)
  const args = client.settingsArgs(selected)
  const save = client.reviewArgs(snap, 'saveReviewSettings', args)
  assert.equal(save.reviewArchives, true)
  assert.equal(save.expectedArchives, false)
  assert.match(client.settingsPlan(snap, args, zh), /历史会话并计费.*每日调用上限[\s\S]*归档片段发送给所选模型提供商.*首次回补归档可能计费/)
  assert.match(client.settingsPlan(snap, args, en), /archives to the chosen model provider.*charges/)
  assert.doesNotMatch(client.settingsPlan(snap, { ...args, reviewArchives: false }, zh), /归档/)
  for (const method of ['reviewNow', 'setDaily', 'rebuildKnowledge']) {
    const request = client.reviewArgs({ ...snap, v2: { reviewArchives: true } }, method)
    assert.equal(request.expectedArchives, true)
    assert.equal(Object.hasOwn(request, 'reviewArchives'), false)
  }
  assert.equal(Object.hasOwn(client.reviewArgs({ ...snap, v2: {} }, 'reviewNow'), 'expectedArchives'), false)
})
