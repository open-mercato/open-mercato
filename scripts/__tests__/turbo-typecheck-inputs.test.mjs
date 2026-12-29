import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript-js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const testFile = /(?:^|\/)(?:__tests__|__integration__|__fixtures__)\/|\.(?:test|spec)\.[cm]?tsx?$/

function closure(start, dependencies) {
  const seen = new Set()
  const pending = [start]
  while (pending.length) {
    const item = pending.pop()
    if (seen.has(item)) continue
    seen.add(item)
    pending.push(...dependencies(item))
  }
  return seen
}

function importSpecifiers(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  const specifiers = []
  function visit(node) {
    let specifier
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier
    if (ts.isExternalModuleReference(node)) specifier = node.expression
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0]
    if (specifier && ts.isStringLiteralLike(specifier)) specifiers.push(specifier.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return specifiers
}

function workspaceInputs(task, typecheck, owners, workspaces) {
  const directory = resolve(root, task.directory)
  const inputs = new Set([resolve(directory, 'package.json')])
  const dependencies = new Set()
  function addPath(file) {
    const relativeFile = relative(root, file)
    const owner = owners.get(relativeFile.split(sep).slice(0, 2).join('/'))
    if (owner && owner !== task.package && !/\.(?:css|json)$/.test(file)) dependencies.add(owner)
    if (!relativeFile.startsWith('..') && existsSync(file) && statSync(file).isFile()) inputs.add(file)
  }
  function addImport(specifier, file) {
    const workspace = specifier.match(/^@open-mercato\/[^/]+/)?.[0]
    if (workspace && workspace !== task.package && workspaces.has(workspace)) dependencies.add(workspace)
    if (specifier.startsWith('.')) addPath(resolve(dirname(file), specifier))
  }

  const configs = new Set(['tsconfig.json', ...Array.from(
    (typecheck?.command ?? '').matchAll(/(?:^|\s)(?:-p|--project)\s+(\S+)/g), ([, file]) => file,
  )])
  const sources = new Set(Object.keys(task.inputs)
    .filter(file => /^(?:generated\/|\.mercato\/generated\/|dist\/.*\.d\.)/.test(file))
    .map(file => resolve(directory, file)))
  for (const config of configs) {
    const file = resolve(directory, config)
    if (!existsSync(file)) continue
    inputs.add(file)
    const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        assert.fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
      },
    })
    for (const source of parsed.fileNames) sources.add(source)
    for (const target of Object.values(parsed.options.paths ?? {}).flat()) {
      addPath(resolve(parsed.options.pathsBasePath ?? parsed.options.baseUrl ?? dirname(file), target.split('*')[0]))
    }
  }
  for (const file of sources) {
    if (!/\.[cm]?tsx?$/.test(file) || testFile.test(file)) continue
    addPath(file)
    for (const specifier of importSpecifiers(file)) addImport(specifier, file)
  }

  const scripts = Array.from((typecheck?.command ?? '').matchAll(/(?:^|\s)node\s+(\.\/[^\s]+\.[cm]?js)/g),
    ([, file]) => resolve(directory, file))
  const visited = new Set()
  while (scripts.length) {
    const file = scripts.pop()
    if (visited.has(file)) continue
    visited.add(file)
    addPath(file)
    for (const specifier of importSpecifiers(file)) {
      addImport(specifier, file)
      if (!specifier.startsWith('.')) continue
      const imported = resolve(dirname(file), specifier)
      if (/\.[cm]?js$/.test(imported) && existsSync(imported)) scripts.push(imported)
    }
  }
  if (visited.has(resolve(root, 'scripts/storybook-generate.mjs'))) {
    // The generator reads these data files directly, outside the JS module graph.
    inputs.add(resolve(root, 'apps/mercato/src/app/globals.css'))
    for (const file of globSync('docs/design-system/figma-audit/*', { cwd: root })) addPath(resolve(root, file))
  }
  return { inputs, dependencies }
}

test('cached Turbo typechecks hash their workspace sources and generator inputs', () => {
  const { tasks } = JSON.parse(execFileSync(process.execPath, [
    resolve(root, 'node_modules/turbo/bin/turbo'), 'run', 'typecheck', '--dry=json',
  ], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))
  const byId = new Map(tasks.map(task => [task.taskId, task]))
  const workspaces = new Map(tasks.filter(task => task.task === 'typecheck-dependencies').map(task => [task.package, task]))
  const owners = new Map([...workspaces].map(([name, task]) => [task.directory, name]))
  const required = new Map([...workspaces].map(([name, task]) => [name,
    workspaceInputs(task, byId.get(`${name}#typecheck`), owners, workspaces),
  ]))
  const cached = tasks.filter(task => task.task === 'typecheck' && task.command !== '<NONEXISTENT>' && task.resolvedTaskDefinition.cache)
  assert.ok(cached.length, 'No cached typecheck tasks found')
  const failures = []
  for (const check of cached) {
    const hashed = new Set()
    for (const id of closure(check.taskId, key => byId.get(key).dependencies)) {
      const task = byId.get(id)
      for (const file of Object.keys(task.inputs)) hashed.add(resolve(root, task.directory, file))
    }
    for (const name of closure(check.package, key => required.get(key).dependencies)) {
      const missing = [...required.get(name).inputs].filter(file => !hashed.has(file))
      if (missing.length) failures.push(`${check.package} → ${name}: ${relative(root, missing[0])} (${missing.length} missing inputs)`)
    }
  }
  assert.equal(failures.length, 0, `Unhashed typecheck inputs:\n${failures.join('\n')}`)
})
