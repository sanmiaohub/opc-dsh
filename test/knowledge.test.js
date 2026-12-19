import test from 'node:test'
import assert from 'node:assert/strict'
import { splitFrontmatter, toFrontmatter } from '../src/frontmatter.js'

test('旧案例 frontmatter 安全往返引号、换行、反斜杠、空数组和证据列表', () => {
  const meta = { id: 'pay', symptom: '含"引号"\n多行\\文本', evidence: ['a,b', 'a:b', 't"t'], hits: 3, stale: false, aliases: [] }
  const body = '## 案例原文\n\n    generator: opc-review\n---\n补充说明'
  const source = `---\n${toFrontmatter(meta)}\n---\n\n${body}\n`
  assert.deepEqual(splitFrontmatter(source), { meta, body, found: true })
})

test('旧案例使用 CRLF、折叠字段和冒号引文时，保留真实归属和失效标记', () => {
  const result = splitFrontmatter(['---', 'generator: opc-review', 'id: pay', 'root_cause: >', '  订单重复',
    '  触发通知', 'evidence:', '  - code:repo/pay.js:8', 'invalidated: true', '---', '原始记录'].join('\r\n'))
  assert.deepEqual(result.meta, { generator: 'opc-review', id: 'pay', root_cause: '订单重复 触发通知',
    evidence: ['code:repo/pay.js:8'], invalidated: true })
  assert.equal(result.body, '原始记录')
})

test('正文中的归属标记及未闭合的头部不能冒充插件元数据', () => {
  for (const source of ['手写案例\n---\ngenerator: opc-review\n---', '---\ngenerator: opc-review']) {
    assert.deepEqual(splitFrontmatter(source), { found: false, meta: {}, body: source })
  }
  assert.deepEqual(splitFrontmatter('---\n__proto__: 1\nconstructor: 2\nid: pay\n---').meta, { id: 'pay' })
})
