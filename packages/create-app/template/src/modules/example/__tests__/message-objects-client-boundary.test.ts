import fs from 'node:fs'
import path from 'node:path'
import clientMessageObjectTypes, { messageObjectTypes as namedClientMessageObjectTypes } from '../message-objects.client'
import serverMessageObjectTypes, { messageObjectTypes as namedServerMessageObjectTypes } from '../message-objects'

jest.mock('../lib/messageObjectPreviews', () => ({
  loadTodoPreview: jest.fn(async (entityId: string, ctx: { tenantId: string; organizationId?: string | null }) => ({
    title: `Todo ${entityId}`,
    subtitle: `${ctx.tenantId}:${ctx.organizationId ?? 'none'}`,
  })),
}))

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

describe('example message-objects client/server isomorphic boundary', () => {
  it('marks message-objects.client.ts as a client module without server preview loaders', () => {
    const clientPath = path.join(moduleRoot, 'message-objects.client.ts')
    const clientSource = fs.readFileSync(clientPath, 'utf8')

    expect(clientSource.trimStart().startsWith("'use client'")).toBe(true)
    expect(namedClientMessageObjectTypes).toBe(clientMessageObjectTypes)
    expect(clientMessageObjectTypes).toHaveLength(1)

    const [clientDef] = clientMessageObjectTypes
    expect(clientDef.PreviewComponent).toBeDefined()
    expect(clientDef.DetailComponent).toBeDefined()
    expect(clientDef.loadPreview).toBeUndefined()
    expect(clientDef.loadAuthorizedPreview).toBeUndefined()
  })

  it('keeps message-objects.client.ts transitive browser import graph free of server-only modules', () => {
    const clientPath = path.join(moduleRoot, 'message-objects.client.ts')
    const edges = collectTransitiveRuntimeImports(clientPath)

    const violations = edges.filter(({ specifier }) =>
      specifier === './message-objects'
      || specifier.endsWith('/message-objects')
      || FORBIDDEN_CLIENT_SPECIFIERS.some((forbidden) => specifier.includes(forbidden)),
    )

    expect(violations).toEqual([])
  })

  it('keeps server message-objects.ts metadata in parity with client and free of UI component imports', () => {
    const serverPath = path.join(moduleRoot, 'message-objects.ts')
    const serverSource = fs.readFileSync(serverPath, 'utf8')
    const serverImports = extractRuntimeImportSpecifiers(serverSource)

    expect(serverImports.some((specifier) => specifier.includes('@open-mercato/ui') || specifier.includes('components/'))).toBe(false)
    expect(namedServerMessageObjectTypes).toBe(serverMessageObjectTypes)
    expect(serverMessageObjectTypes).toHaveLength(clientMessageObjectTypes.length)

    const [serverDef] = serverMessageObjectTypes
    const [clientDef] = clientMessageObjectTypes

    expect(typeof serverDef.loadPreview).toBe('function')
    expect(serverDef.PreviewComponent).toBeUndefined()
    expect(serverDef.DetailComponent).toBeUndefined()
    expect({
      module: serverDef.module,
      entityType: serverDef.entityType,
      messageTypes: serverDef.messageTypes,
      entityId: serverDef.entityId,
      optionLabelField: serverDef.optionLabelField,
      labelKey: serverDef.labelKey,
      icon: serverDef.icon,
      actions: serverDef.actions,
    }).toEqual({
      module: clientDef.module,
      entityType: clientDef.entityType,
      messageTypes: clientDef.messageTypes,
      entityId: clientDef.entityId,
      optionLabelField: clientDef.optionLabelField,
      labelKey: clientDef.labelKey,
      icon: clientDef.icon,
      actions: clientDef.actions,
    })
  })

  it('delegates server loadPreview to lib/messageObjectPreviews on the server', async () => {
    const [serverDef] = serverMessageObjectTypes
    const preview = await serverDef.loadPreview!('todo-123', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(preview).toEqual({
      title: 'Todo todo-123',
      subtitle: 'tenant-1:org-1',
    })
  })
})
