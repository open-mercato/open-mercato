import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript-js'
import { VariableDeclarationKind } from 'ts-morph'
import type { GeneratorExtension } from '../extension'
import {
  MODULE_CODE_EXTENSIONS,
  resolveStandaloneSourceMirrorBase,
  scanModuleDir,
  SCAN_CONFIGS,
  stripModuleCodeExtension,
  type ModuleRoots,
  type ScannedFile,
} from '../scanner'
import { arrayLiteral, arrowFunction, identifier, methodCall, nullishCoalesce, objectLiteral, propertyAccess, writeValue } from '../ast'
import { dynamicImportExpression, renderGeneratedTsSource } from './shared'

type DashboardWidgetEntry = {
  moduleId: string
  key: string
  source: 'app' | 'package'
  importPath: string
}

function readRegisteredWidgetKey(absolutePath: string): string | undefined {
  if (!fs.existsSync(absolutePath)) return undefined
  const source = ts.createSourceFile(absolutePath, fs.readFileSync(absolutePath, 'utf8'), ts.ScriptTarget.Latest, true)
  const values = new Map<string, string>()
  let exportName: string | undefined
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      const exported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue
        if (!ts.isStringLiteralLike(declaration.initializer) || !declaration.initializer.text) continue
        values.set(declaration.name.text, declaration.initializer.text)
        if (exported && declaration.name.text === 'dashboardWidgetKey') exportName = declaration.name.text
      }
    } else if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause
      && ts.isNamedExports(statement.exportClause)) {
      const key = statement.exportClause.elements.find((item) => item.name.text === 'dashboardWidgetKey')
      if (key) exportName = (key.propertyName ?? key.name).text
    }
  }
  return exportName ? values.get(exportName) : undefined
}

export function resolveDashboardWidgetKey(moduleId: string, roots: ModuleRoots, file: ScannedFile): string {
  const relative = path.join('widgets', 'dashboard', file.relPath)
  const fallback = [moduleId, ...stripModuleCodeExtension(file.relPath).split('/')].join(':')
  const packageBase = resolveStandaloneSourceMirrorBase(roots.pkgBase) ?? roots.pkgBase
  if (!file.fromApp) return readRegisteredWidgetKey(path.join(packageBase, relative)) ?? fallback
  const appKey = readRegisteredWidgetKey(path.join(roots.appBase, relative))
  if (appKey) return appKey
  const packagePath = stripModuleCodeExtension(path.join(packageBase, relative))
  const packageExtension = MODULE_CODE_EXTENSIONS.find((extension) => fs.existsSync(packagePath + extension))
  return (packageExtension && readRegisteredWidgetKey(packagePath + packageExtension)) ?? fallback
}

export function createDashboardWidgetsExtension(): GeneratorExtension {
  const widgetEntries = new Map<string, DashboardWidgetEntry>()

  return {
    id: 'registry.dashboard-widgets',
    outputFiles: ['dashboard-widgets.generated.ts'],
    scanModule(ctx) {
      const files = scanModuleDir(ctx.roots, SCAN_CONFIGS.dashboardWidgets)
      for (const { relPath, fromApp } of files) {
        const segments = relPath.split('/')
        const file = segments.pop() ?? ''
        const base = stripModuleCodeExtension(file)
        const importPath = ctx.sanitizeGeneratedModuleSpecifier(
          `${fromApp ? ctx.imps.appBase : ctx.imps.pkgBase}/widgets/dashboard/${[...segments, base].join('/')}`
        )
        const key = resolveDashboardWidgetKey(ctx.moduleId, ctx.roots, { relPath, fromApp })
        const entry: DashboardWidgetEntry = {
          moduleId: ctx.moduleId,
          key,
          source: fromApp ? 'app' : 'package',
          importPath,
        }
        const existing = widgetEntries.get(key)
        if (!existing || (existing.source !== 'app' && entry.source === 'app')) {
          widgetEntries.set(key, entry)
        }
      }
    },
    generateOutput() {
      const entries = Array.from(widgetEntries.entries())
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, entry]) =>
          objectLiteral([
            { name: 'moduleId', value: entry.moduleId },
            { name: 'key', value: entry.key },
            { name: 'source', value: entry.source },
            {
              name: 'loader',
              value: arrowFunction({
                body: methodCall(dynamicImportExpression(entry.importPath), 'then', [
                  arrowFunction({
                    parameters: ['mod'],
                    body: nullishCoalesce([
                      propertyAccess(identifier('mod'), 'default'),
                      identifier('mod'),
                    ]),
                  }),
                ]),
              }),
            },
          ]),
        )

      const output = renderGeneratedTsSource({
        fileName: 'dashboard-widgets.generated.ts',
        imports: [
          { namedImports: [{ name: 'ModuleDashboardWidgetEntry', isTypeOnly: true }], moduleSpecifier: '@open-mercato/shared/modules/registry' },
        ],
        build(sourceFile) {
          sourceFile.addVariableStatement({
            declarationKind: VariableDeclarationKind.Const,
            isExported: true,
            declarations: [
              {
                name: 'dashboardWidgetEntries',
                type: 'ModuleDashboardWidgetEntry[]',
                initializer: arrayLiteral(entries, writeValue),
              },
            ],
          })
        },
      })

      return new Map([['dashboard-widgets.generated.ts', output]])
    },
  }
}
