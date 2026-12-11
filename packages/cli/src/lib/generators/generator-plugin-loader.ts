import fs from 'node:fs'
import ts from 'typescript-js'
import type { GeneratorPlugin, GeneratorPluginEntry } from '@open-mercato/shared/modules/generators'

export type LoadModuleGeneratorPluginsInput = {
  moduleId: string
  sourceFile: string
  importModule: (sourceFile: string) => Promise<unknown>
  readSource?: (sourceFile: string) => string
  warn?: (message: string) => void
}

function scriptKindFor(sourceFile: string): ts.ScriptKind {
  return sourceFile.endsWith('.js') || sourceFile.endsWith('.mjs') || sourceFile.endsWith('.cjs')
    ? ts.ScriptKind.JS
    : ts.ScriptKind.TS
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text
  return null
}

function isRequiredPluginLiteral(node: ts.ObjectLiteralExpression): boolean {
  const assignments = node.properties.filter(ts.isPropertyAssignment)
  const declaresId = node.properties.some((property) =>
    (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
    && propertyNameText(property.name) === 'id')
  return declaresId && assignments.some((property) =>
    propertyNameText(property.name) === 'required'
    && property.initializer.kind === ts.SyntaxKind.TrueKeyword)
}

export function declaresRequiredGeneratorPlugin(source: string, sourceFile = 'generators.ts'): boolean {
  const parsed = ts.createSourceFile(sourceFile, source, ts.ScriptTarget.Latest, true, scriptKindFor(sourceFile))
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (ts.isObjectLiteralExpression(node) && isRequiredPluginLiteral(node)) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isGeneratorPlugin(value: unknown): value is GeneratorPlugin {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.id === 'string'
    && candidate.id.length > 0
    && typeof candidate.conventionFile === 'string'
    && typeof candidate.outputFileName === 'string'
}

function readPluginList(moduleExports: unknown): unknown[] {
  if (!moduleExports || typeof moduleExports !== 'object') return []
  const record = moduleExports as Record<string, unknown>
  const list = record.generatorPlugins ?? record.default
  return Array.isArray(list) ? list : []
}

export async function loadModuleGeneratorPlugins(input: LoadModuleGeneratorPluginsInput): Promise<GeneratorPlugin[]> {
  const warn = input.warn ?? ((message: string) => console.warn(message))
  let moduleExports: unknown
  try {
    moduleExports = await input.importModule(input.sourceFile)
  } catch (error) {
    const readSource = input.readSource ?? ((file: string) => fs.readFileSync(file, 'utf8'))
    let required = false
    try {
      required = declaresRequiredGeneratorPlugin(readSource(input.sourceFile), input.sourceFile)
    } catch {
      required = false
    }
    if (required) {
      throw new Error(
        `[internal] Required generator plugin of module "${input.moduleId}" failed to load from ${input.sourceFile}: ${describeError(error)}`,
      )
    }
    warn(`[generate] Skipping generator plugins of module "${input.moduleId}" (${input.sourceFile}): ${describeError(error)}`)
    return []
  }

  const plugins: GeneratorPlugin[] = []
  for (const candidate of readPluginList(moduleExports)) {
    if (isGeneratorPlugin(candidate)) {
      plugins.push(candidate)
      continue
    }
    const declaredRequired = !!candidate && typeof candidate === 'object' && (candidate as Record<string, unknown>).required === true
    const label = candidate && typeof candidate === 'object' && typeof (candidate as Record<string, unknown>).id === 'string'
      ? String((candidate as Record<string, unknown>).id)
      : 'unnamed'
    if (declaredRequired) {
      throw new Error(`[internal] Required generator plugin "${label}" of module "${input.moduleId}" is not a valid GeneratorPlugin`)
    }
    warn(`[generate] Skipping invalid generator plugin "${label}" of module "${input.moduleId}"`)
  }
  return plugins
}

export type ValidateGeneratorPluginInput = {
  plugin: GeneratorPlugin
  entries: GeneratorPluginEntry[]
  warn?: (message: string) => void
}

export async function validateGeneratorPlugin(input: ValidateGeneratorPluginInput): Promise<void> {
  const { plugin } = input
  if (typeof plugin.validate !== 'function') return
  const warn = input.warn ?? ((message: string) => console.warn(message))
  try {
    await plugin.validate({ pluginId: plugin.id, entries: input.entries })
  } catch (error) {
    if (plugin.required === true) {
      throw new Error(`[internal] Required generator plugin "${plugin.id}" rejected its entries: ${describeError(error)}`)
    }
    warn(`[generate] Generator plugin "${plugin.id}" validation failed: ${describeError(error)}`)
  }
}
