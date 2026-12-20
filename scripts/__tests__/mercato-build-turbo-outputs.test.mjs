import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const readMercatoBuildOutputs = () => {
  const { tasks } = JSON.parse(
    readFileSync(new URL('../../apps/mercato/turbo.json', import.meta.url), 'utf8'),
  )
  return tasks.build.outputs
}

test('mercato#build caches the production Next.js output', () => {
  assert.ok(readMercatoBuildOutputs().includes('.mercato/next/**'))
})

test('mercato#build excludes the Next.js build cache and the dev-server output from the Turbo cache', () => {
  const outputs = readMercatoBuildOutputs()
  assert.ok(outputs.includes('!.mercato/next/cache/**'))
  assert.ok(
    outputs.includes('!.mercato/next/dev/**'),
    'the dev-server distDir (.mercato/next/dev) must never be packed into the mercato#build cache artifact',
  )
})
