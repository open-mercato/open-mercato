import path from 'node:path'

export const bootPresets = ['empty', 'crm', 'wms'] as const
export type BootPreset = typeof bootPresets[number]

const requiredGoldenPath: Record<BootPreset, string> = {
  empty: 'TC-AUTH-8784-preset-boot-empty.spec.ts',
  crm: 'TC-CRM-8784-preset-boot-crm.spec.ts',
  wms: 'TC-WMS-8784-preset-boot-fulfillment.spec.ts',
}
const requiredCrawl = 'TC-CONF-8784-preset-boot-navigation.spec.ts'

export function assertPresetGoldenPaths(preset: BootPreset, paths: string[]): void {
  const selected = new Set(paths.map((file) => path.basename(file)))
  for (const required of [requiredCrawl, requiredGoldenPath[preset]]) {
    if (!selected.has(required)) throw new Error(`${preset} did not select the required integration spec ${required}`)
  }
}
