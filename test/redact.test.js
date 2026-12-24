import assert from 'node:assert/strict'
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { clean } from '../src/engine.js'
import { isSensitive, looksLikeSecret, redactLine, sanitizePath, validateCodePath } from '../src/redact.js'
import { temporary } from './temp.js'

test('路径只按段筛查：允许业务配置、认证和长文件名，拒绝穿越、隐藏目录、密钥和依赖产物', () => {
  const path = 'app/auth/config/settings/' + 'a'.repeat(232) + '.ts'
  assert.equal(path.length, 260)
  const opaque = 'H2wFr1QyN4bgJ7uLt3WmO6scR9zVx8De'
  assert.equal(looksLikeSecret(opaque), true)
  assert.equal(sanitizePath(`src/${opaque}/routes.ts`), false)
  for (const rel of [path, 'app/会员/OrderService.go', 'config.js', 'settings.py', 'auth/index.vue', 'note.md']) {
    assert.equal(sanitizePath(rel), true, rel)
  }
  for (const rel of [null, '', path + 'x', '/a.js', 'C:/a.js', 'a\\b.js', 'a//b.js', 'a/../b.js', 'a/./b.js',
    '.env.js', '.git/a.js', 'a/.workbench/a.js', 'a/MySecrets.go', 'Credential.js', 'a/PrivateKey.kt',
    'a/keys/index.ts', 'a/server.pem.js', 'env/a.js', 'vendor/a.go', 'node_modules/lib.js', 'dist/a.js',
    'build/a.js', 'a.min.js', 'a.js\x00', 'app/ghp_fixture.ts']) assert.equal(sanitizePath(rel), false, rel)
})

test('代码限定配置仓库、后缀、普通文件和真实路径；无配置仅允许根文件', () => {
  const cwd = temporary('redact'), repos = [{ dir: 'app' }]
  mkdirSync(join(cwd, 'app/src'), { recursive: true })
  for (const ext of ['go', 'uts', 'groovy', 'sql', 'tsx', 'vue', 'js']) {
    const path = `app/src/settings.${ext}`
    writeFileSync(join(cwd, path), 'fixture')
    assert.ok(validateCodePath(cwd, path, repos))
    assert.equal(validateCodePath(cwd, path), false)
    assert.equal(validateCodePath(cwd, path, [{ dir: 'ap' }]), false)
  }
  writeFileSync(join(cwd, 'index.js'), 'fixture')
  assert.ok(validateCodePath(cwd, 'index.js'))
  assert.equal(validateCodePath(cwd, 'index.js', repos), false)
  writeFileSync(join(cwd, 'app/doc.md'), 'fixture')
  mkdirSync(join(cwd, 'app/dir.js'))
  symlinkSync('src', join(cwd, 'app/linked'))
  symlinkSync('src/settings.js', join(cwd, 'app/link.js'))
  linkSync(join(cwd, 'index.js'), join(cwd, 'app/hard.js'))
  for (const rel of ['app/linked/settings.js', 'app/link.js', 'app/hard.js', 'app/doc.md', 'app/dir.js',
    'app/missing.js', 'app/../index.js']) assert.equal(validateCodePath(cwd, rel, repos), false, rel)
})

test('文本保留路由、长变量、七位数字与业务讨论，不以整个路径计算熵', () => {
  for (const line of ['检查 auth、password 和 token 过期处理', 'GET /api/v1/order/1234567/detail',
    'app/server/features/account/permissions/controllers/OrderManagementController.ts:190',
    'resolveCustomerAccountPermissionValidationResult2', 'ORDER_HISTORY_ACCOUNT_SETTLEMENT_RECORD',
    'src/CustomerAccountPermissionValidationResult.ts', 'app/task-history/index.vue', 'return Support::Build()',
    'check_user_account_permission_before_update', '截止日期 20261224，最大值 10000000']) {
    assert.equal(isSensitive(line), false, line)
    assert.equal(redactLine(line), line)
    assert.equal(clean(line), line)
  }
})

test('敏感模式在切片、截断和字面量掩码前拒绝整行', () => {
  for (const item of ['sk-fixture', 'ghp_fixture', 'AKIAABCDEFGHIJKLMNOP', 'xoxb-fixture', 'xoxa-fixture',
    'xoxp-fixture', 'xoxr-fixture', 'xoxs-fixture', 'eyJabc.dummy.sign', '-----BEGIN CERTIFICATE-----',
    'H2wFr1QyN4bgJ7uLt3WmO6scR9zVx8De', 'H2wFr1QyN4bg_J7uLt3Wm-O6scR9zVx8De', 'VGhpcyBpcyBhIHN5bnRoZXRpYyBmaXh0dXJlLg==',
    'password: fixture', 'pass\u200bword：fixture', '令牌＝fixture', '"api_key": "fixture"', 'Cookie：fixture',
    'Bearer fixture', 'authorization = fixture', 'session-hidden', 'mysql://localhost/db', 'redis://db',
    'db@tcp(localhost:3306)', 'a@example.invalid', '127.0.0.1', '[2001:db8::1]', '12345678901',
    'SELECT id FROM orders', 'insert into orders values (1)', 'update orders set id=1', 'delete from orders']) {
    const line = `note ${item}`
    assert.equal(isSensitive(line), true, item)
    assert.equal(redactLine(line), '')
    assert.equal(redactLine(line, 'code'), '')
    assert.equal(clean(line, 4), '')
  }
})

test('代码保留 import、ORM、常量和枚举比较，不泄露字符串或不完整字面量', () => {
  const route = '/api/V2/EXAMPLE/ORDERS/PAYMENT/RECORDS/:id'
  assert.equal(looksLikeSecret(route), false)
  assert.equal(redactLine(`router.get("${route}")`, 'code'), `router.get(${route})`)
  assert.equal(redactLine('router.get("/api/orders?name=hidden")', 'code'), 'router.get(…)')
  assert.equal(redactLine('import { load } from "./orders"', 'code'), 'import { load } from …')
  for (const line of ['db.select(fields).where(cond).update(values)', 'const LIMIT = 1234567', 'return values']) {
    assert.equal(redactLine(line, 'code'), line)
  }
  assert.equal(redactLine('if (status === "PAID") return "hidden";', 'code'), 'if (status === PAID) return …;')
  assert.equal(redactLine('const x = "unfinished', 'code'), '')
  assert.equal(redactLine('const sql = "SELECT * FROM orders"', 'code'), '')
})
