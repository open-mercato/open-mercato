import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'

const repoRoot = resolve(__dirname, '../../../..')
const legacyAiAssistantEvents = new Set([
  'ai.action.confirmed',
  'ai.action.cancelled',
  'ai.action.expired',
  'ai.token_usage.recorded',
])

function eventIds(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  const ids: string[] = []

  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
      && node.name.text === 'id' && ts.isStringLiteralLike(node.initializer)) {
      ids.push(node.initializer.text)
    }
    ts.forEachChild(node, visit)
  }

  visit(source)
  return ids
}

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
      const sourcePath = relative(repoRoot, file)
      for (const id of eventIds(file)) {
        if (id.startsWith(`${moduleEntry.name}.`)) continue
        if (sourcePath === 'packages/ai-assistant/src/modules/ai_assistant/events.ts' && legacyAiAssistantEvents.has(id)) continue
        violations.push(`${sourcePath}: ${id}`)
      }
    }
  }

  expect(violations).toEqual([])
})
