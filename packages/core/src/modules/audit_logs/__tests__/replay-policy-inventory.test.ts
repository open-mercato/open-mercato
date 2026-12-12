import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

function repoRoot(): string {
  let dir = process.cwd()
  while (!fs.existsSync(path.join(dir, 'packages', 'core', 'package.json'))) {
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error('Repository root not found')
    dir = parent
  }
  return dir
}

function commandFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const item = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : commandFiles(item)
    return entry.isFile() && entry.name.endsWith('.ts') ? [item] : []
  })
}

it('gives every shipped undoable command a trusted historical replay policy', () => {
  const root = repoRoot()
  const files = fs.readdirSync(path.join(root, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const modules = path.join(root, 'packages', entry.name, 'src', 'modules')
      if (!fs.existsSync(modules)) return []
      return fs.readdirSync(modules, { withFileTypes: true })
        .filter((module) => module.isDirectory())
        .flatMap((module) => commandFiles(path.join(modules, module.name, 'commands')))
    })
  const missing: string[] = []
  for (const file of files) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node)
        && node.type?.getText(source).includes('CommandHandler')
        && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
        const properties = new Map(node.initializer.properties
          .filter(ts.isPropertyAssignment)
          .map((property) => [property.name.getText(source), property.initializer.getText(source)]))
        const hasUndo = node.initializer.properties.some((property) =>
          (ts.isMethodDeclaration(property) || ts.isPropertyAssignment(property)) && property.name?.getText(source) === 'undo')
        const explicitlyUndoable = properties.get('isUndoable') === 'true'
        const nonUndoable = properties.get('isUndoable') === 'false'
        const hasPolicyMethod = node.initializer.properties.some((property) =>
          ts.isMethodDeclaration(property) && property.name.getText(source) === 'authorizeReplay')
        if (!nonUndoable && (hasUndo || explicitlyUndoable)
          && !properties.has('requiredFeatures') && !properties.has('authorizeReplay') && !hasPolicyMethod) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
          missing.push(`${path.relative(root, file)}:${line}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  expect(missing).toEqual([])
})
