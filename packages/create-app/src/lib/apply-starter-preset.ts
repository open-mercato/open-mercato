import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePreset, type ModuleEntry } from './starter-presets.js'
import type { PresetInactiveCapability } from './preset-inventory.js'

export { resolvePreset, type ResolvedPreset } from './starter-presets.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

export function generateModulesTs(modules: ModuleEntry[]): string {
  const moduleLines = modules
    .map((m) => `  { id: '${m.id}', from: '${m.from}' },`)
    .join('\n')

  const template = readFileSync(join(__dirname, 'templates', 'modules-ts.template'), 'utf8')
  return template.replace('{{MODULES}}', moduleLines)
}

export function applyStarterPreset(
  presetId: string,
  targetDir: string,
  inactiveOptional: PresetInactiveCapability[] = [],
): void {
  const resolved = resolvePreset(presetId)

  if (resolved.isClassic) return

  writeFileSync(join(targetDir, 'src', 'modules.ts'), generateModulesTs(resolved.modules))

  for (const relativePath of resolved.filesToRemove) {
    rmSync(join(targetDir, relativePath), { recursive: true, force: true })
  }

  writeFileSync(
    join(targetDir, '.mercato', 'starter-preset.json'),
    JSON.stringify({ preset: presetId, generatedAt: new Date().toISOString(), inactiveOptional }, null, 2) + '\n',
  )
}
