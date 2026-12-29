import assert from 'node:assert/strict'
import test from 'node:test'
import type { NextConfig } from 'next'

import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
} from 'next/constants'

import resolveMainAppConfig from '../../../../apps/mercato/next.config'
import storefrontConfig from '../../../../apps/storefront/next.config'
import resolveTemplateConfig from '../../template/next.config'

type ExportedNextConfig = NextConfig | ((phase: string) => NextConfig)

function resolveNextConfig(exported: ExportedNextConfig, phase: string): NextConfig {
  return typeof exported === 'function' ? exported(phase) : exported
}

const CONFIG_TARGETS: ReadonlyArray<{ name: string; exported: ExportedNextConfig }> = [
  { name: 'apps/mercato', exported: resolveMainAppConfig },
  { name: 'apps/storefront', exported: storefrontConfig },
  { name: 'packages/create-app/template', exported: resolveTemplateConfig },
]

for (const phase of [PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER]) {
  for (const target of CONFIG_TARGETS) {
    test(`${target.name} disables the Next.js image optimizer in ${phase}`, () => {
      const config = resolveNextConfig(target.exported, phase)

      assert.equal(
        config.images?.unoptimized,
        true,
        `${target.name} next.config.ts must set images.unoptimized = true in ${phase} to keep /_next/image disabled`,
      )
    })
  }
}
