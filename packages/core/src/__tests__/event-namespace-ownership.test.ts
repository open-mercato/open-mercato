import { existsSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { EventModuleConfigBase } from '@open-mercato/shared/modules/events'

const repoRoot = resolve(__dirname, '../../../..')
const legacyAiAssistantEvents = new Set([
  'ai.action.confirmed',
  'ai.action.cancelled',
  'ai.action.expired',
  'ai.token_usage.recorded',
])

test('first-party module event IDs use their owning module prefix', () => {
  const moduleRoots = ['packages', 'apps'].flatMap((directory) => {
    const root = join(repoRoot, directory)
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name, 'src', 'modules'))
  })
  moduleRoots.push(join(repoRoot, 'packages/create-app/template/src/modules'))

  const violations: string[] = []
  for (const root of moduleRoots.filter(existsSync)) {
    for (const moduleEntry of readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      const file = join(root, moduleEntry.name, 'events.ts')
      if (!existsSync(file)) continue
      const sourcePath = relative(repoRoot, file).split(sep).join('/')
      const eventModule = jest.requireActual<{ default?: EventModuleConfigBase; eventsConfig?: EventModuleConfigBase }>(file)
      const config = eventModule.default ?? eventModule.eventsConfig
      if (config?.moduleId !== moduleEntry.name) {
        violations.push(`${sourcePath}: expected moduleId ${moduleEntry.name}, received ${config?.moduleId}`)
        continue
      }
      for (const { id } of config.events) {
        if (id.startsWith(`${moduleEntry.name}.`)) continue
        if (sourcePath === 'packages/ai-assistant/src/modules/ai_assistant/events.ts' && legacyAiAssistantEvents.has(id)) continue
        violations.push(`${sourcePath}: ${id}`)
      }
    }
  }

  expect(violations).toEqual([])
})
