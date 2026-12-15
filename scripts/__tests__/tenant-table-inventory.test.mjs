import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const generator = fileURLToPath(new URL('../generate-rls-table-inventory.mjs', import.meta.url))
const builtShared = new URL('../../packages/shared/dist/lib/db/tableInventory.js', import.meta.url)

test('the checked-in database inventory matches built-in ORM metadata and declarations', {
  skip: !process.env.CI && !existsSync(builtShared) && 'Build workspace packages to check ORM metadata',
}, () => {
  const result = spawnSync(process.execPath, [generator, '--check'], { encoding: 'utf8', timeout: 60_000 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr || result.stdout)
})
