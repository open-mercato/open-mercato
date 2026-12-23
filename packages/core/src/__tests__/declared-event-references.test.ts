import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import fg from 'fast-glob'
import ts from 'typescript-js'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { matchWildcardPattern } from '@open-mercato/shared/lib/patterns/wildcard'
import { applicationLifecycleEvents } from '@open-mercato/shared/lib/runtime/events'
import type { EventModuleConfigBase } from '@open-mercato/shared/modules/events'

const repoRoot = resolve(__dirname, '../../../..')

type DeclaredEventInfo = {
  id: string
  clientBroadcast: boolean
  portalBroadcast: boolean
  sourcePath: string
}

type ClientHookChannel = 'backoffice' | 'portal'

const BACKOFFICE_HOOKS = new Set(['useAppEvent', 'useAppEventCoalesced', 'useLiveRefetch'])
const PORTAL_HOOKS = new Set(['usePortalAppEvent', 'usePortalLiveRefetch'])
const ALL_CLIENT_HOOKS = new Set([...BACKOFFICE_HOOKS, ...PORTAL_HOOKS])

const BRIDGE_RECONNECTED_EVENT_ID = 'om:bridge:reconnected'
const PORTAL_BRIDGE_RECONNECTED_EVENT_ID = 'om:portal-bridge:reconnected'

const KNOWN_EXTERNAL_CONSTANTS: Record<string, string> = {
  BRIDGE_RECONNECTED_EVENT_ID,
  PORTAL_BRIDGE_RECONNECTED_EVENT_ID,
}

/**
 * Subscribers that intentionally listen to an optional/future module that is not
 * present in this repository yet. Each entry is checked to ensure it stays
 * referenced and not yet declared so stale exceptions are pruned automatically.
 */
const OPTIONAL_EXTERNAL_SUBSCRIBER_EVENTS: ReadonlyArray<{
  file: string
  event: string
  reason: string
}> = [
  {
    file: 'packages/core/src/modules/wms/subscribers/procurement-goods-receipt-created.ts',
    event: 'procurement.goods_receipt.created',
    reason: 'Speculative integration subscriber for an optional/future procurement module',
  },
]

/**
 * Generic hook wrappers that intentionally forward a caller-supplied event pattern
 * parameter to an underlying SSE hook. Each entry is self-pruned if the call site
 * changes or becomes statically resolvable.
 */
const DYNAMIC_CLIENT_HOOK_ALLOWLIST: ReadonlyArray<{
  file: string
  hook: string
  arg: string
  reason: string
}> = [
  {
    file: 'packages/guided-tours/src/modules/guided_tours/runtime/standalone/engine-host.tsx',
    hook: 'useAppEvent',
    arg: 'event',
    reason: 'Generic EventAdvance component forwarding a step-configured event prop',
  },
  {
    file: 'packages/ui/src/backend/injection/useOperationProgress.ts',
    hook: 'useAppEvent',
    arg: 'operationPattern',
    reason: 'Generic progress hook forwarding a caller-supplied operationPattern parameter',
  },
]

const SYNC_BEFORE_TO_POST_CRUD: ReadonlyArray<readonly [string, string]> = [
  ['.creating', '.created'],
  ['.updating', '.updated'],
  ['.deleting', '.deleted'],
]

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join('/')
}

function unwrapExpression(expression: ts.Expression | undefined): ts.Expression | undefined {
  while (
    expression &&
    (ts.isParenthesizedExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression) ||
      ts.isTypeAssertionExpression(expression))
  ) {
    expression = expression.expression
  }
  return expression
}

function collectStringConstants(sourceFile: ts.SourceFile): Map<string, string> {
  const constants = new Map<string, string>()

  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initializer = unwrapExpression(node.initializer)
      if (!initializer) return

      if (ts.isStringLiteralLike(initializer)) {
        constants.set(node.name.text, initializer.text)
      } else if (ts.isObjectLiteralExpression(initializer)) {
        for (const prop of initializer.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
          ) {
            const propValue = unwrapExpression(prop.initializer)
            if (propValue && ts.isStringLiteralLike(propValue)) {
              constants.set(`${node.name.text}.${prop.name.text}`, propValue.text)
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return constants
}

function resolveImportTsFile(fromFile: string, specifier: string, rootDir: string = repoRoot): string | null {
  let base: string | null = null
  if (specifier.startsWith('.')) {
    base = resolve(dirname(fromFile), specifier)
  } else if (specifier.startsWith('@open-mercato/')) {
    const rest = specifier.slice('@open-mercato/'.length)
    const slashIndex = rest.indexOf('/')
    const pkgName = slashIndex === -1 ? rest : rest.slice(0, slashIndex)
    const subpath = slashIndex === -1 ? 'index' : rest.slice(slashIndex + 1)
    if (!pkgName || pkgName.includes('..') || subpath.includes('..')) return null
    base = resolve(rootDir, 'packages', pkgName, 'src', subpath)
  }
  if (!base) return null
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function collectExportedMetadataDeclarations(sourceFile: ts.SourceFile): ts.VariableDeclaration[] {
  const exportedIdentifiers = new Set<string>()
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        const localName = element.propertyName ? element.propertyName.text : element.name.text
        exportedIdentifiers.add(localName)
      }
    }
  }

  const declarations: ts.VariableDeclaration[] = []
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue
    const hasExportModifier =
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'metadata') continue
      if (hasExportModifier || exportedIdentifiers.has('metadata')) {
        declarations.push(declaration)
      }
    }
  }
  return declarations
}

function buildConstantResolver(fileCache: Map<string, Map<string, string>>, rootDir: string = repoRoot) {
  function getConstantsForFile(absPath: string): Map<string, string> {
    const cached = fileCache.get(absPath)
    if (cached) return cached
    const content = readFileSync(absPath, 'utf8')
    const sf = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest)
    const map = collectStringConstants(sf)
    fileCache.set(absPath, map)
    return map
  }

  return function resolveStringExpression(
    expression: ts.Expression | undefined,
    sourceFile: ts.SourceFile,
    absFilePath: string,
    localConstants: Map<string, string>,
    importedBindings: Map<string, { specifier: string; importedName: string }>,
  ): string | null {
    const unwrapped = unwrapExpression(expression)
    if (!unwrapped) return null
    if (ts.isStringLiteralLike(unwrapped)) return unwrapped.text

    if (ts.isIdentifier(unwrapped)) {
      const name = unwrapped.text
      if (localConstants.has(name)) return localConstants.get(name)!
      if (name in KNOWN_EXTERNAL_CONSTANTS) return KNOWN_EXTERNAL_CONSTANTS[name]
      const binding = importedBindings.get(name)
      if (binding) {
        const target = resolveImportTsFile(absFilePath, binding.specifier, rootDir)
        if (target) {
          const targetConsts = getConstantsForFile(target)
          if (targetConsts.has(binding.importedName)) return targetConsts.get(binding.importedName)!
        }
      }
      return null
    }

    if (ts.isPropertyAccessExpression(unwrapped) && ts.isIdentifier(unwrapped.expression)) {
      const rootName = unwrapped.expression.text
      const propName = unwrapped.name.text
      const compound = `${rootName}.${propName}`
      if (localConstants.has(compound)) return localConstants.get(compound)!
      if (rootName === 'applicationLifecycleEvents' && propName in applicationLifecycleEvents) {
        return applicationLifecycleEvents[propName as keyof typeof applicationLifecycleEvents]
      }
      const binding = importedBindings.get(rootName)
      if (binding) {
        if (
          binding.specifier === '@open-mercato/shared/lib/runtime/events' &&
          binding.importedName === 'applicationLifecycleEvents' &&
          propName in applicationLifecycleEvents
        ) {
          return applicationLifecycleEvents[propName as keyof typeof applicationLifecycleEvents]
        }
        const target = resolveImportTsFile(absFilePath, binding.specifier, rootDir)
        if (target) {
          const targetConsts = getConstantsForFile(target)
          const targetCompound = `${binding.importedName}.${propName}`
          if (targetConsts.has(targetCompound)) return targetConsts.get(targetCompound)!
        }
      }
      return null
    }

    return null
  }
}

function collectNamedImports(sourceFile: ts.SourceFile): Map<string, { specifier: string; importedName: string }> {
  const imports = new Map<string, { specifier: string; importedName: string }>()
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    if (!ts.isStringLiteralLike(statement.moduleSpecifier)) continue
    const specifier = statement.moduleSpecifier.text
    const bindings = statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      const localName = element.name.text
      const importedName = element.propertyName ? element.propertyName.text : localName
      imports.set(localName, { specifier, importedName })
    }
  }
  return imports
}

function loadDeclaredEvents(): Map<string, DeclaredEventInfo> {
  const moduleRoots = ['packages', 'apps'].flatMap((directory) => {
    const root = join(repoRoot, directory)
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name, 'src', 'modules'))
  })
  moduleRoots.push(join(repoRoot, 'packages/create-app/template/src/modules'))

  const declared = new Map<string, DeclaredEventInfo>()

  for (const root of moduleRoots.filter(existsSync)) {
    for (const moduleEntry of readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      const file = join(root, moduleEntry.name, 'events.ts')
      if (!existsSync(file)) continue
      const sourcePath = toPosixPath(relative(repoRoot, file))
      const eventModule = jest.requireActual<{
        default?: EventModuleConfigBase
        eventsConfig?: EventModuleConfigBase
      }>(file)
      const config = eventModule.default ?? eventModule.eventsConfig
      if (!config?.events) continue
      for (const definition of config.events) {
        declared.set(definition.id, {
          id: definition.id,
          clientBroadcast: definition.clientBroadcast === true,
          portalBroadcast: definition.portalBroadcast === true,
          sourcePath,
        })
      }
    }
  }

  for (const id of Object.values(applicationLifecycleEvents)) {
    declared.set(id, {
      id,
      clientBroadcast: false,
      portalBroadcast: false,
      sourcePath: 'packages/shared/src/lib/runtime/events.ts',
    })
  }

  return declared
}

function validateSubscriberEvent(
  eventPattern: string,
  sync: boolean,
  declared: Map<string, DeclaredEventInfo>,
): string | null {
  const declaredIds = [...declared.keys()]
  if (declaredIds.some((id) => matchEventPattern(id, eventPattern))) {
    return null
  }
  if (sync) {
    for (const [beforeSuffix, postSuffix] of SYNC_BEFORE_TO_POST_CRUD) {
      if (eventPattern.endsWith(beforeSuffix)) {
        const postEvent = `${eventPattern.slice(0, -beforeSuffix.length)}${postSuffix}`
        if (declaredIds.some((id) => matchEventPattern(id, postEvent))) return null
      }
    }
  }
  return `subscriber pattern "${eventPattern}" does not match any declared event`
}

function validateClientHookEvent(
  eventPattern: string,
  channel: ClientHookChannel,
  declared: Map<string, DeclaredEventInfo>,
): string | null {
  if (eventPattern === BRIDGE_RECONNECTED_EVENT_ID) {
    return channel === 'backoffice'
      ? null
      : `portal hook uses backoffice reconnect event "${eventPattern}" instead of "${PORTAL_BRIDGE_RECONNECTED_EVENT_ID}"`
  }
  if (eventPattern === PORTAL_BRIDGE_RECONNECTED_EVENT_ID) {
    return channel === 'portal'
      ? null
      : `backoffice hook uses portal reconnect event "${eventPattern}" instead of "${BRIDGE_RECONNECTED_EVENT_ID}"`
  }

  const matched = [...declared.values()].filter((info) => matchWildcardPattern(info.id, eventPattern))
  if (matched.length === 0) {
    return `${channel} hook pattern "${eventPattern}" does not match any declared event`
  }
  if (channel === 'backoffice' && !matched.some((info) => info.clientBroadcast)) {
    return `backoffice hook pattern "${eventPattern}" matches declared event(s) without clientBroadcast: true`
  }
  if (channel === 'portal' && !matched.some((info) => info.portalBroadcast)) {
    return `portal hook pattern "${eventPattern}" matches declared event(s) without portalBroadcast: true`
  }
  return null
}

function validateRawEmitEvent(
  eventId: string,
  declared: Map<string, DeclaredEventInfo>,
): string | null {
  if (declared.has(eventId)) return null
  return `raw eventBus emit "${eventId}" is not declared in any module events.ts`
}

function isEventBusReceiver(receiverText: string): boolean {
  if (/eventsConfig|commandBus|window|document/i.test(receiverText)) return false
  return /\b(?:eventBus|bus|events)\b/i.test(receiverText)
}

describe('declared event reference guard', () => {
  test('validator helpers catch typos, wildcard misses, missing broadcast flags, and undeclared emits', () => {
    const sample = new Map<string, DeclaredEventInfo>([
      ['sales.order.created', { id: 'sales.order.created', clientBroadcast: false, portalBroadcast: false, sourcePath: 'sales/events.ts' }],
      ['example.todo.created', { id: 'example.todo.created', clientBroadcast: true, portalBroadcast: false, sourcePath: 'example/events.ts' }],
      ['example.todo_announcement.published', { id: 'example.todo_announcement.published', clientBroadcast: false, portalBroadcast: true, sourcePath: 'example/events.ts' }],
      ['staff.timesheets.time_entry.created', { id: 'staff.timesheets.time_entry.created', clientBroadcast: true, portalBroadcast: false, sourcePath: 'staff/events.ts' }],
    ])

    // Subscribers
    expect(validateSubscriberEvent('sales.order.created', false, sample)).toBeNull()
    expect(validateSubscriberEvent('sales.order.*', false, sample)).toBeNull()
    expect(validateSubscriberEvent('*', false, sample)).toBeNull()
    expect(validateSubscriberEvent('sales.order.cretaed', false, sample)).toMatch(/does not match/)
    // Backend EventBus uses single-segment wildcards, so staff.* must NOT match 4-segment staff.timesheets.time_entry.created
    expect(validateSubscriberEvent('staff.*', false, sample)).toMatch(/does not match/)
    // Sync before-CRUD derived from declared post-CRUD (exact and single-segment wildcard)
    expect(validateSubscriberEvent('example.todo.creating', true, sample)).toBeNull()
    expect(validateSubscriberEvent('example.*.creating', true, sample)).toBeNull()
    expect(validateSubscriberEvent('example.tdoo.creating', true, sample)).toMatch(/does not match/)
    expect(validateSubscriberEvent('example.todo.creating', false, sample)).toMatch(/does not match/)

    // Backoffice & portal client hooks
    expect(validateClientHookEvent('example.todo.created', 'backoffice', sample)).toBeNull()
    expect(validateClientHookEvent('staff.*', 'backoffice', sample)).toBeNull()
    expect(validateClientHookEvent('example.todo.cretaed', 'backoffice', sample)).toMatch(/does not match/)
    expect(validateClientHookEvent('sales.order.created', 'backoffice', sample)).toMatch(/clientBroadcast/)
    expect(validateClientHookEvent('example.todo_announcement.published', 'portal', sample)).toBeNull()
    expect(validateClientHookEvent('example.todo.created', 'portal', sample)).toMatch(/portalBroadcast/)
    expect(validateClientHookEvent(BRIDGE_RECONNECTED_EVENT_ID, 'backoffice', sample)).toBeNull()
    expect(validateClientHookEvent(BRIDGE_RECONNECTED_EVENT_ID, 'portal', sample)).toMatch(/backoffice reconnect/)
    expect(validateClientHookEvent(PORTAL_BRIDGE_RECONNECTED_EVENT_ID, 'portal', sample)).toBeNull()
    expect(validateClientHookEvent(PORTAL_BRIDGE_RECONNECTED_EVENT_ID, 'backoffice', sample)).toMatch(/portal reconnect/)

    // Raw eventBus emits
    expect(validateRawEmitEvent('sales.order.created', sample)).toBeNull()
    expect(validateRawEmitEvent('sales.order.cretaed', sample)).toMatch(/not declared/)
  })

  test('resolves directory barrel imports without EISDIR and ignores non-exported local metadata', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'declared-events-guard-'))
    try {
      const libDir = join(tempDir, 'lib')
      mkdirSync(libDir, { recursive: true })
      const barrelFile = join(libDir, 'index.ts')
      const subscriberFile = join(tempDir, 'subscriber.ts')
      writeFileSync(barrelFile, "export const EVENTS = { CREATED: 'sales.order.created' } as const\n")
      writeFileSync(
        subscriberFile,
        [
          "import { EVENTS } from './lib'",
          'export const metadata = { event: EVENTS.CREATED }',
          'export default function handle(dynamicName: string) {',
          '  const metadata = { event: dynamicName }',
          '  return metadata',
          '}',
        ].join('\n'),
      )

      expect(resolveImportTsFile(subscriberFile, './lib', tempDir)).toBe(barrelFile)

      const content = readFileSync(subscriberFile, 'utf8')
      const sourceFile = ts.createSourceFile(subscriberFile, content, ts.ScriptTarget.Latest)
      const localConstants = collectStringConstants(sourceFile)
      const importedBindings = collectNamedImports(sourceFile)
      const resolveStringExpression = buildConstantResolver(new Map())

      const matchedEvents: Array<string | null> = []
      for (const declaration of collectExportedMetadataDeclarations(sourceFile)) {
        const init = unwrapExpression(declaration.initializer)
        if (init && ts.isObjectLiteralExpression(init)) {
          for (const prop of init.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'event') {
              matchedEvents.push(
                resolveStringExpression(prop.initializer, sourceFile, subscriberFile, localConstants, importedBindings),
              )
            }
          }
        }
      }

      expect(matchedEvents).toEqual(['sales.order.created'])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  test('resolves @open-mercato/* package-specifier constants and matches events receivers', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'declared-events-pkg-'))
    try {
      const constantsDir = join(tempDir, 'packages', 'core', 'src', 'modules', 'staff', 'lib')
      const consumerDir = join(tempDir, 'packages', 'core', 'src', 'modules', 'staff', 'frontend')
      mkdirSync(constantsDir, { recursive: true })
      mkdirSync(consumerDir, { recursive: true })

      const constantsFile = join(constantsDir, 'portalSupport.ts')
      const consumerFile = join(consumerDir, 'page.tsx')
      writeFileSync(
        constantsFile,
        [
          "export const PORTAL_SUPPORT_UPDATED_EVENT = 'staff.support_ticket.portal_updated'",
          "export const SUPPORT_EVENTS = { CREATED: 'staff.support_ticket.created' } as const",
        ].join('\n'),
      )
      writeFileSync(
        consumerFile,
        [
          "import { PORTAL_SUPPORT_UPDATED_EVENT, SUPPORT_EVENTS } from '@open-mercato/core/modules/staff/lib/portalSupport'",
          'usePortalAppEvent(PORTAL_SUPPORT_UPDATED_EVENT, () => {})',
          'useAppEvent(SUPPORT_EVENTS.CREATED, () => {})',
        ].join('\n'),
      )

      expect(
        resolveImportTsFile(consumerFile, '@open-mercato/core/modules/staff/lib/portalSupport', tempDir),
      ).toBe(constantsFile)

      const content = readFileSync(consumerFile, 'utf8')
      const sourceFile = ts.createSourceFile(consumerFile, content, ts.ScriptTarget.Latest)
      const localConstants = collectStringConstants(sourceFile)
      const importedBindings = collectNamedImports(sourceFile)
      const resolveStringExpression = buildConstantResolver(new Map(), tempDir)

      const resolvedArgs: Array<string | null> = []
      function visitCalls(node: ts.Node): void {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ALL_CLIENT_HOOKS.has(node.expression.text)) {
          resolvedArgs.push(
            resolveStringExpression(node.arguments[0], sourceFile, consumerFile, localConstants, importedBindings),
          )
        }
        ts.forEachChild(node, visitCalls)
      }
      visitCalls(sourceFile)

      expect(resolvedArgs).toEqual(['staff.support_ticket.portal_updated', 'staff.support_ticket.created'])

      // Receiver matching for eventBus / bus / dependency-object events
      expect(isEventBusReceiver('eventBus')).toBe(true)
      expect(isEventBusReceiver('this.bus')).toBe(true)
      expect(isEventBusReceiver('deps.events')).toBe(true)
      expect(isEventBusReceiver('deps.applyDeps.events')).toBe(true)
      expect(isEventBusReceiver('demotionDeps.events')).toBe(true)
      expect(isEventBusReceiver('eventsConfig')).toBe(false)
      expect(isEventBusReceiver('commandBus')).toBe(false)
      expect(isEventBusReceiver('window')).toBe(false)
      expect(isEventBusReceiver('document')).toBe(false)
      expect(isEventBusReceiver('emitter')).toBe(false)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  test('every subscriber, client event hook, and raw eventBus emit references a declared event', () => {
    const declared = loadDeclaredEvents()
    expect(declared.size).toBeGreaterThan(500)

    const files = fg
      .sync('{apps/*,packages/*,packages/create-app/template}/src/**/*.{ts,tsx,mts,cts}', {
        cwd: repoRoot,
        ignore: [
          '**/{__tests__,__integration__,__fixtures__,fixtures,migrations,node_modules}/**',
          '**/*.{test,spec,generated,d}.{ts,tsx,mts,cts}',
          'packages/core/src/compat/**',
        ],
      })
      .sort()

    const constantFileCache = new Map<string, Map<string, string>>()
    const resolveStringExpression = buildConstantResolver(constantFileCache)

    const allowlistByKey = new Map(
      OPTIONAL_EXTERNAL_SUBSCRIBER_EVENTS.map((entry) => [`${entry.file}::${entry.event}`, entry]),
    )
    const matchedAllowlistKeys = new Set<string>()
    const dynamicHookAllowlistByKey = new Map(
      DYNAMIC_CLIENT_HOOK_ALLOWLIST.map((entry) => [`${entry.file}::${entry.hook}::${entry.arg}`, entry]),
    )
    const matchedDynamicHookKeys = new Set<string>()

    const violations: string[] = []
    let checkedSubscribers = 0
    let checkedClientHooks = 0
    let checkedRawEmits = 0

    for (const relFile of files) {
      const normalizedFile = toPosixPath(relFile)
      const isSubscriber = normalizedFile.includes('/subscribers/')
      const absPath = resolve(repoRoot, relFile)
      const content = readFileSync(absPath, 'utf8')

      const hasClientHook =
        /\b(?:useAppEvent|useAppEventCoalesced|useLiveRefetch|usePortalAppEvent|usePortalLiveRefetch)\b/.test(content)
      const hasEmitCall = /\.(?:emit|emitEvent)\s*\(/.test(content)

      if (!isSubscriber && !hasClientHook && !hasEmitCall) continue

      const sourceFile = ts.createSourceFile(relFile, content, ts.ScriptTarget.Latest)
      const localConstants = collectStringConstants(sourceFile)
      const importedBindings = collectNamedImports(sourceFile)
      constantFileCache.set(absPath, localConstants)

      if (isSubscriber) {
        for (const declaration of collectExportedMetadataDeclarations(sourceFile)) {
          const init = unwrapExpression(declaration.initializer)
          if (init && ts.isObjectLiteralExpression(init)) {
            let hasEventProperty = false
            let eventValue: string | null = null
            let sync = false
            for (const prop of init.properties) {
              if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue
              if (prop.name.text === 'event') {
                hasEventProperty = true
                eventValue = resolveStringExpression(
                  prop.initializer,
                  sourceFile,
                  absPath,
                  localConstants,
                  importedBindings,
                )
              } else if (prop.name.text === 'sync') {
                const syncInit = unwrapExpression(prop.initializer)
                if (syncInit && syncInit.kind === ts.SyntaxKind.TrueKeyword) sync = true
              }
            }
            if (hasEventProperty && !eventValue) {
              const { line } = sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile))
              violations.push(
                `${normalizedFile}:${line + 1}: subscriber metadata.event could not be statically resolved to a string`,
              )
            } else if (eventValue) {
              checkedSubscribers += 1
              const allowKey = `${normalizedFile}::${eventValue}`
              const error = validateSubscriberEvent(eventValue, sync, declared)
              if (error) {
                if (allowlistByKey.has(allowKey)) {
                  matchedAllowlistKeys.add(allowKey)
                } else {
                  const { line } = sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile))
                  violations.push(`${normalizedFile}:${line + 1}: ${error}`)
                }
              } else if (allowlistByKey.has(allowKey)) {
                violations.push(
                  `${normalizedFile}: allowlisted optional event "${eventValue}" is now declared — remove it from OPTIONAL_EXTERNAL_SUBSCRIBER_EVENTS`,
                )
              }
            }
          }
        }
      }

      if (!hasClientHook && !hasEmitCall) continue

      function visit(node: ts.Node): void {

        if (
          hasClientHook &&
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          ALL_CLIENT_HOOKS.has(node.expression.text)
        ) {
          const hookName = node.expression.text
          const channel: ClientHookChannel = PORTAL_HOOKS.has(hookName) ? 'portal' : 'backoffice'
          const arg0 = unwrapExpression(node.arguments[0])
          const resolvedPatterns: string[] = []
          const unresolvedArgs: string[] = []
          if (arg0 && ts.isArrayLiteralExpression(arg0)) {
            if (arg0.elements.length === 0) {
              unresolvedArgs.push('[]')
            } else {
              for (const element of arg0.elements) {
                const resolved = resolveStringExpression(element, sourceFile, absPath, localConstants, importedBindings)
                if (resolved) resolvedPatterns.push(resolved)
                else unresolvedArgs.push(element.getText(sourceFile))
              }
            }
          } else {
            const resolved = resolveStringExpression(arg0, sourceFile, absPath, localConstants, importedBindings)
            if (resolved) resolvedPatterns.push(resolved)
            else unresolvedArgs.push(arg0 ? arg0.getText(sourceFile) : '<missing>')
          }

          for (const unresolvedArg of unresolvedArgs) {
            const dynamicKey = `${normalizedFile}::${hookName}::${unresolvedArg}`
            if (dynamicHookAllowlistByKey.has(dynamicKey)) {
              matchedDynamicHookKeys.add(dynamicKey)
            } else {
              const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
              violations.push(
                `${normalizedFile}:${line + 1} (${hookName}): event pattern "${unresolvedArg}" could not be statically resolved`,
              )
            }
          }

          for (const pattern of resolvedPatterns) {
            checkedClientHooks += 1
            const error = validateClientHookEvent(pattern, channel, declared)
            if (error) {
              const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
              violations.push(`${normalizedFile}:${line + 1} (${hookName}): ${error}`)
            }
          }
        }

        if (
          hasEmitCall &&
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'emit' || node.expression.name.text === 'emitEvent')
        ) {
          const receiverText = node.expression.expression.getText(sourceFile)
          if (isEventBusReceiver(receiverText)) {
            const eventId = resolveStringExpression(
              node.arguments[0],
              sourceFile,
              absPath,
              localConstants,
              importedBindings,
            )
            if (eventId) {
              checkedRawEmits += 1
              const error = validateRawEmitEvent(eventId, declared)
              if (error) {
                const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
                violations.push(`${normalizedFile}:${line + 1}: ${error}`)
              }
            }
          }
        }

        ts.forEachChild(node, visit)
      }

      visit(sourceFile)
    }

    for (const [allowKey, entry] of allowlistByKey.entries()) {
      if (!matchedAllowlistKeys.has(allowKey)) {
        violations.push(
          `${entry.file}: stale OPTIONAL_EXTERNAL_SUBSCRIBER_EVENTS entry for "${entry.event}" — remove it`,
        )
      }
    }

    for (const [dynamicKey, entry] of dynamicHookAllowlistByKey.entries()) {
      if (!matchedDynamicHookKeys.has(dynamicKey)) {
        violations.push(
          `${entry.file}: stale DYNAMIC_CLIENT_HOOK_ALLOWLIST entry for "${entry.hook}(${entry.arg})" — remove it`,
        )
      }
    }

    expect(checkedSubscribers).toBeGreaterThan(200)
    expect(checkedClientHooks).toBeGreaterThan(50)
    expect(checkedRawEmits).toBeGreaterThan(50)
    expect(violations).toEqual([])
  })
})
