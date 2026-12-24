import fs from 'node:fs'
import path from 'node:path'
import clientMessageObjectTypes, { messageObjectTypes as namedClientMessageObjectTypes } from '../message-objects.client'
import serverMessageObjectTypes from '../message-objects'

const moduleRoot = path.resolve(__dirname, '..')

const FORBIDDEN_CLIENT_SPECIFIERS = [
  'messageObjectPreviews',
  '@open-mercato/shared/lib/di/container',
  '@open-mercato/core/bootstrap',
  '@open-mercato/queue',
  '@open-mercato/queue-provider-local',
  '@mikro-orm/',
  'node:fs',
  'node:path',
]

function extractRuntimeImportSpecifiers(source: string): string[] {
  const specifiers: string[] = []
  const staticImportRe = /^\s*import\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm
  const exportFromRe = /^\s*export\s+(?!type\b)[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm
  const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

  for (const regex of [staticImportRe, exportFromRe, dynamicImportRe]) {
    for (const match of source.matchAll(regex)) {
      if (match[1]) specifiers.push(match[1])
    }
  }

  return specifiers
}

function resolveLocalModuleFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const basePath = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  return null
}

function collectTransitiveRuntimeImports(entryFile: string): Array<{ file: string; specifier: string }> {
  const visited = new Set<string>()
  const queue = [entryFile]
  const edges: Array<{ file: string; specifier: string }> = []

  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current)) continue
    visited.add(current)

    const source = fs.readFileSync(current, 'utf8')
    for (const specifier of extractRuntimeImportSpecifiers(source)) {
      edges.push({ file: path.relative(moduleRoot, current), specifier })
      const resolvedLocal = resolveLocalModuleFile(current, specifier)
      if (resolvedLocal && !visited.has(resolvedLocal)) {
        queue.push(resolvedLocal)
      }
    }
  }

  return edges
}

describe('inbox_ops message-objects client/server isomorphic boundary', () => {
  it('marks message-objects.client.ts as a client module without server preview loaders', () => {
    const clientPath = path.join(moduleRoot, 'message-objects.client.ts')
    const clientSource = fs.readFileSync(clientPath, 'utf8')

    expect(clientSource.trimStart().startsWith("'use client'")).toBe(true)
    expect(namedClientMessageObjectTypes).toBe(clientMessageObjectTypes)
    expect(clientMessageObjectTypes).toHaveLength(1)

    const [clientDef] = clientMessageObjectTypes
    expect(clientDef.PreviewComponent).toBeDefined()
    expect(clientDef.loadPreview).toBeUndefined()
    expect(clientDef.loadAuthorizedPreview).toBeUndefined()
  })

  it('keeps message-objects.client.ts transitive browser import graph free of server-only modules', () => {
    const clientPath = path.join(moduleRoot, 'message-objects.client.ts')
    const edges = collectTransitiveRuntimeImports(clientPath)

    const violations = edges.filter(({ specifier }) =>
      FORBIDDEN_CLIENT_SPECIFIERS.some((forbidden) => specifier.includes(forbidden)),
    )

    expect(violations).toEqual([])
  })

  it('keeps server message-objects.ts metadata in parity with client and free of UI component imports', () => {
    const serverPath = path.join(moduleRoot, 'message-objects.ts')
    const serverSource = fs.readFileSync(serverPath, 'utf8')
    const serverImports = extractRuntimeImportSpecifiers(serverSource)

    expect(serverImports.some((specifier) => specifier.includes('components/'))).toBe(false)
    expect(serverMessageObjectTypes).toHaveLength(clientMessageObjectTypes.length)

    const [serverDef] = serverMessageObjectTypes
    const [clientDef] = clientMessageObjectTypes

    expect(typeof serverDef.loadPreview).toBe('function')
    expect(serverDef.PreviewComponent).toBeUndefined()
    expect({
      module: serverDef.module,
      entityType: serverDef.entityType,
      previewRequiredFeatures: serverDef.previewRequiredFeatures,
      messageTypes: serverDef.messageTypes,
      labelKey: serverDef.labelKey,
      icon: serverDef.icon,
      actions: serverDef.actions,
    }).toEqual({
      module: clientDef.module,
      entityType: clientDef.entityType,
      previewRequiredFeatures: clientDef.previewRequiredFeatures,
      messageTypes: clientDef.messageTypes,
      labelKey: clientDef.labelKey,
      icon: clientDef.icon,
      actions: clientDef.actions,
    })
  })
})
