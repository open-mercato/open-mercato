import assert from 'node:assert/strict'
import test from 'node:test'
import { assertPresetGoldenPaths } from '../lib/standalone-preset-golden-paths.ts'

const crawl = 'configs/__integration__/TC-CONF-8784-preset-boot-navigation.spec.ts'
const golden = 'wms/__integration__/TC-WMS-8784-preset-boot-fulfillment.spec.ts'

test('preset boot fails if the module golden path is missing from discovery', () => {
  assert.throws(() => assertPresetGoldenPaths('wms', [crawl]), /TC-WMS-8784/)
  assert.throws(() => assertPresetGoldenPaths('wms', [golden]), /TC-CONF-8784/)
  assert.doesNotThrow(() => assertPresetGoldenPaths('wms', [crawl, golden]))
})
