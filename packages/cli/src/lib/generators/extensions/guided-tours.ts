import { VariableDeclarationKind, type WriterFunction } from 'ts-morph'
import type { GeneratorExtension } from '../extension'
import { arrayLiteral, writeValue } from '../ast'
import {
  emptyArray,
  moduleEntry,
  namespaceFallback,
  namespaceImportSpec,
  renderGeneratedTsSource,
} from './shared'

type ConventionRegistryOptions = {
  id: string
  relativePath: string
  prefix: string
  outputFile: string
  entryKey: string
  members: string[]
  entryTypeName: string
  exportName: string
  itemType: { name: string; moduleSpecifier: string }
}

/**
 * Standalone (lazy-import friendly) registries for guided-tour convention files.
 * Neither output is wired into bootstrap registries: client runtimes import the
 * generated file on demand.
 */
function createConventionArrayExtension(options: ConventionRegistryOptions): GeneratorExtension {
  const imports: Array<ReturnType<typeof namespaceImportSpec>> = []
  const entries: WriterFunction[] = []

  return {
    id: options.id,
    outputFiles: [options.outputFile],
    scanModule(ctx) {
      ctx.processStandaloneConfig({
        roots: ctx.roots,
        imps: ctx.imps,
        modId: ctx.moduleId,
        relativePath: options.relativePath,
        prefix: options.prefix,
        importIdRef: ctx.importIdRef,
        standaloneImports: imports,
        standaloneEntries: entries,
        writeConfig: ({ importName, moduleId }) =>
          moduleEntry(moduleId, [
            {
              name: options.entryKey,
              value: namespaceFallback({
                importName,
                members: options.members,
                fallback: emptyArray(),
                castType: `${options.itemType.name}[]`,
              }),
            },
          ]),
      })
    },
    generateOutput() {
      const output = renderGeneratedTsSource({
        fileName: options.outputFile,
        imports: [
          { namedImports: [{ name: options.itemType.name, isTypeOnly: true }], moduleSpecifier: options.itemType.moduleSpecifier },
          ...imports,
        ],
        build(sourceFile) {
          sourceFile.addTypeAlias({
            name: options.entryTypeName,
            isExported: true,
            type: `{ moduleId: string; ${options.entryKey}: ${options.itemType.name}[] }`,
          })
          sourceFile.addVariableStatement({
            declarationKind: VariableDeclarationKind.Const,
            isExported: true,
            declarations: [
              {
                name: options.exportName,
                type: `${options.entryTypeName}[]`,
                initializer: arrayLiteral(entries, writeValue),
              },
            ],
          })
        },
      })
      return new Map([[options.outputFile, output]])
    },
  }
}

export function createTourAnchorsExtension(): GeneratorExtension {
  return createConventionArrayExtension({
    id: 'registry.tour-anchors',
    relativePath: 'tour-anchors.ts',
    prefix: 'TOUR_ANCHORS',
    outputFile: 'tour-anchors.generated.ts',
    entryKey: 'anchors',
    members: ['tourAnchors', 'default'],
    entryTypeName: 'TourAnchorsEntry',
    exportName: 'tourAnchorEntries',
    itemType: { name: 'TourAnchorDefinition', moduleSpecifier: '@open-mercato/shared/lib/guided-tours/registry' },
  })
}

export function createGuidedToursExtension(): GeneratorExtension {
  return createConventionArrayExtension({
    id: 'registry.guided-tours',
    relativePath: 'guided-tours.ts',
    prefix: 'GUIDED_TOURS',
    outputFile: 'guided-tours.generated.ts',
    entryKey: 'tours',
    members: ['guidedTours', 'default'],
    entryTypeName: 'GuidedToursEntry',
    exportName: 'guidedTourEntries',
    itemType: { name: 'ResolvedGuidedTourDefinition', moduleSpecifier: '@open-mercato/shared/lib/guided-tours/tour-definition' },
  })
}
