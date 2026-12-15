import { after } from 'node:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export function temporary(name) {
  const prefix = join(realpathSync(tmpdir()), `opc-${name}-`)
  const dir = mkdtempSync(prefix)
  after(() => {
    if (realpathSync(dir) !== dir || !dir.startsWith(prefix)) throw Error('测试目录路径变化')
    rmSync(dir, { recursive: true })
  })
  return dir
}
