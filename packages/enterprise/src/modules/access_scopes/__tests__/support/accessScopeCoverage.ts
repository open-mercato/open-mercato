import fs from 'node:fs'
import path from 'node:path'
import type { AccessScopeDeclarationEntry } from '../../lib/declarations'
import { compareCodeUnits } from '../../lib/resolution'

export type CoverageSourceFile = { path: string; source: string }

export type CoverageExemptions = {
  routes: Record<string, string>
  commands: Record<string, string>
  children: Record<string, string>
}

export type CoverageInput = {
  entries: readonly AccessScopeDeclarationEntry[]
  routeFiles: readonly CoverageSourceFile[]
  commandFiles: readonly CoverageSourceFile[]
  searchFiles: readonly CoverageSourceFile[]
  entityFiles: readonly CoverageSourceFile[]
  exemptions: CoverageExemptions
}

const DIRECT_READ_PATTERN = /\bfindWithDecryption\b|\bfindOneWithDecryption\b|\bfindAndCountWithDecryption\b|\bem\.find|\bgetKysely\b|\.execute\(/
const ACCESS_PATTERN = /\bresolveRouteRecordReadGuard\(|\bcreateRecordReadGuard\(|\bgetRecordAccess\(|\baccessSubject\s*:|\bmakeCrudRoute\s*(?:<[^>]*>)?\(/
const QUERY_ENGINE_PATTERN = /\b(?:queryEngine|qe)\.query\s*(?:<[^>]*>)?\(/
const PROJECT_ROWS_PATTERN = /\bprojectRows\(|\bprojectRecord\(/
const FIELD_QUERY_CHECK_PATTERN = /\bfieldHook\.validateQuery\(/
const FIELD_EXEMPTION_SUFFIX = '#fields'
const CRUD_ROUTE_PATTERN = /\bmakeCrudRoute\s*(?:<[^>]*>)?\(/
const MODULE_PATH_PATTERN = /(?:^|\/)modules\/([a-z0-9_]+)\//

function moduleOfPath(filePath: string): string | null {
  return filePath.match(MODULE_PATH_PATTERN)?.[1] ?? null
}

function moduleOfEntity(entityId: string): string {
  return entityId.slice(0, entityId.indexOf(':'))
}

function slugOfEntity(entityId: string): string {
  return entityId.slice(entityId.indexOf(':') + 1)
}

function pascalCase(slug: string): string {
  return slug.split('_').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function sorted(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort(compareCodeUnits)
}

function rowBoundEntities(entries: readonly AccessScopeDeclarationEntry[]): Set<string> {
  const bound = new Set<string>()
  for (const { declarations } of entries) {
    for (const binding of declarations.bindings ?? []) {
      if (binding.kind !== 'field') bound.add(binding.entityId)
    }
  }
  return bound
}

function fieldBoundEntities(entries: readonly AccessScopeDeclarationEntry[]): Set<string> {
  const bound = new Set<string>()
  for (const { declarations } of entries) {
    for (const binding of declarations.bindings ?? []) {
      if (binding.kind === 'field') bound.add(binding.entityId)
    }
  }
  return bound
}

function parentBoundEntities(entries: readonly AccessScopeDeclarationEntry[]): Set<string> {
  const children = new Set<string>()
  for (const { declarations } of entries) {
    for (const binding of declarations.bindings ?? []) {
      if (binding.kind === 'parent') children.add(binding.entityId)
    }
  }
  return children
}

function referencesEntity(source: string, entityId: string): boolean {
  const moduleId = moduleOfEntity(entityId)
  const slug = slugOfEntity(entityId)
  return new RegExp(`\\b${pascalCase(slug)}\\b`).test(source)
    || source.includes(`'${entityId}'`)
    || source.includes(`"${entityId}"`)
    || new RegExp(`\\bE\\.${escapeRegExp(moduleId)}\\.${escapeRegExp(slug)}\\b`).test(source)
}

export function routeUrlOfFile(filePath: string): string | null {
  const match = filePath.match(/(?:^|\/)modules\/([a-z0-9_]+)\/api\/(.*)route\.ts$/)
  if (!match) return null
  const rest = match[2].replace(/\/$/, '')
  return rest ? `/api/${match[1]}/${rest}` : `/api/${match[1]}`
}

function matchesExemption(key: string, exemptions: Record<string, string>): boolean {
  if (key in exemptions) return true
  return Object.keys(exemptions).some((pattern) => pattern.endsWith('.*') && key.startsWith(pattern.slice(0, -1)))
}

function allBoundEntities(entries: readonly AccessScopeDeclarationEntry[]): Set<string> {
  const bound = new Set<string>()
  for (const { declarations } of entries) {
    for (const binding of declarations.bindings ?? []) {
      bound.add(binding.entityId)
    }
  }
  return bound
}

/** A route exemption keyed `<url>#fields` waives only the field projection check; row access stays required. */
export function findUncoveredRouteReads(input: CoverageInput): string[] {
  const bound = allBoundEntities(input.entries)
  if (bound.size === 0) return []
  const rowBound = rowBoundEntities(input.entries)
  const fieldBound = fieldBoundEntities(input.entries)
  const declaredRoutes = new Set(input.entries.flatMap(({ declarations }) => (declarations.routes ?? []).map((route) => route.path)))
  const offenders: string[] = []
  for (const file of input.routeFiles) {
    const url = routeUrlOfFile(file.path)
    if (!url || declaredRoutes.has(url) || matchesExemption(url, input.exemptions.routes)) continue
    if (!DIRECT_READ_PATTERN.test(file.source)) continue
    const guardsRows = ACCESS_PATTERN.test(file.source)
    const guardsFields = PROJECT_ROWS_PATTERN.test(file.source)
      || CRUD_ROUTE_PATTERN.test(file.source)
      || FIELD_QUERY_CHECK_PATTERN.test(file.source)
      || matchesExemption(`${url}${FIELD_EXEMPTION_SUFFIX}`, input.exemptions.routes)
    for (const entityId of bound) {
      if ((!rowBound.has(entityId) || guardsRows) && (!fieldBound.has(entityId) || guardsFields)) continue
      if (referencesEntity(file.source, entityId)) offenders.push(`${url} reads ${entityId}`)
    }
  }
  return sorted(offenders)
}

/**
 * Enforces the S5 contract (H9c): `QueryEngine` runs `validateQuery`, not `projectRows`.
 * Every route calling `queryEngine.query(...)` on a bound entity must project rows
 * (`projectRows`/`projectRecord`), use `makeCrudRoute` (without extra direct queries),
 * or carry a documented exemption in `access-scopes-coverage.exemptions.json`.
 */
export function findUncoveredQueryEngineRoutes(input: CoverageInput): string[] {
  const bound = allBoundEntities(input.entries)
  if (bound.size === 0) return []
  const declaredRoutes = new Set(input.entries.flatMap(({ declarations }) => (declarations.routes ?? []).map((route) => route.path)))
  const offenders: string[] = []
  for (const file of input.routeFiles) {
    const url = routeUrlOfFile(file.path)
    if (!url || declaredRoutes.has(url) || matchesExemption(url, input.exemptions.routes)) continue
    if (!QUERY_ENGINE_PATTERN.test(file.source) || PROJECT_ROWS_PATTERN.test(file.source)) continue
    for (const entityId of bound) {
      if (referencesEntity(file.source, entityId)) offenders.push(`${url} queries ${entityId} without projectRows`)
    }
  }
  return sorted(offenders)
}

export function extractCommandIds(source: string, moduleId: string): string[] {
  const pattern = new RegExp(`\\bid:\\s*['"](${escapeRegExp(moduleId)}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)['"]`, 'g')
  return sorted(Array.from(source.matchAll(pattern), (match) => match[1]))
}

export function findUnmappedCommands(input: CoverageInput): string[] {
  const boundModules = new Set(Array.from(allBoundEntities(input.entries), moduleOfEntity))
  if (boundModules.size === 0) return []
  const mapped = new Set(input.entries.flatMap(({ declarations }) => (declarations.commands ?? []).flatMap((command) => command.commandIds)))
  const offenders: string[] = []
  for (const file of input.commandFiles) {
    const moduleId = moduleOfPath(file.path)
    if (!moduleId || !boundModules.has(moduleId)) continue
    for (const commandId of extractCommandIds(file.source, moduleId)) {
      if (!mapped.has(commandId) && !matchesExemption(commandId, input.exemptions.commands)) offenders.push(commandId)
    }
  }
  return sorted(offenders)
}

export function extractIndexedEntityIds(source: string): string[] {
  const pattern = /\bentityId:\s*(?:['"]([a-z0-9_]+:[a-z0-9_]+)['"]|E\.([a-z0-9_]+)\.([a-z0-9_]+)\b)/g
  return sorted(Array.from(source.matchAll(pattern), (match) => match[1] ?? `${match[2]}:${match[3]}`))
}

function classBody(source: string, className: string): string | null {
  const start = source.search(new RegExp(`export\\s+class\\s+${className}\\b`))
  if (start < 0) return null
  const next = source.slice(start + 1).search(/export\s+class\s+/)
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next)
}

function childColumns(parentEntityId: string): string[] {
  const slug = slugOfEntity(parentEntityId)
  return Array.from(new Set([`${slug}_id`, `${slug.slice(slug.lastIndexOf('_') + 1)}_id`]))
}

function referencesParent(body: string, parentEntityId: string): boolean {
  const parentClass = pascalCase(slugOfEntity(parentEntityId))
  if (new RegExp(`ManyToOne\\(\\s*\\(\\)\\s*=>\\s*${parentClass}\\b`).test(body)) return true
  return childColumns(parentEntityId).some((column) => new RegExp(`\\b(?:name|fieldName):\\s*['"]${column}['"]`).test(body))
}

export function findUnboundIndexedChildren(input: CoverageInput): string[] {
  const bound = rowBoundEntities(input.entries)
  if (bound.size === 0) return []
  const parentBound = parentBoundEntities(input.entries)
  const indexed = sorted(input.searchFiles.flatMap((file) => extractIndexedEntityIds(file.source)))
  const offenders: string[] = []
  for (const childId of indexed) {
    if (bound.has(childId) || parentBound.has(childId) || childId in input.exemptions.children) continue
    const childModule = moduleOfEntity(childId)
    const body = input.entityFiles
      .filter((file) => moduleOfPath(file.path) === childModule)
      .map((file) => classBody(file.source, pascalCase(slugOfEntity(childId))))
      .find((candidate): candidate is string => candidate !== null)
    if (!body) continue
    for (const parentId of bound) {
      if (parentId !== childId && referencesParent(body, parentId)) offenders.push(`${childId} is an indexed child of ${parentId}`)
    }
  }
  return sorted(offenders)
}

export function listStaleExemptions(input: CoverageInput): string[] {
  const stale: string[] = []
  const routeUrls = new Set(input.routeFiles.map((file) => routeUrlOfFile(file.path)).filter((url): url is string => url !== null))
  for (const route of Object.keys(input.exemptions.routes)) {
    if (!routeUrls.has(route.replace(FIELD_EXEMPTION_SUFFIX, ''))) stale.push(`routes:${route}`)
  }
  const commandIds = new Set(input.commandFiles.flatMap((file) => {
    const moduleId = moduleOfPath(file.path)
    return moduleId ? extractCommandIds(file.source, moduleId) : []
  }))
  for (const pattern of Object.keys(input.exemptions.commands)) {
    const matches = pattern.endsWith('.*')
      ? Array.from(commandIds).some((commandId) => commandId.startsWith(pattern.slice(0, -1)))
      : commandIds.has(pattern)
    if (!matches) stale.push(`commands:${pattern}`)
  }
  const indexed = new Set(input.searchFiles.flatMap((file) => extractIndexedEntityIds(file.source)))
  for (const child of Object.keys(input.exemptions.children)) {
    if (!indexed.has(child)) stale.push(`children:${child}`)
  }
  return sorted(stale)
}

function collectFiles(directory: string, accept: (relativePath: string) => boolean, root: string, output: CoverageSourceFile[]): void {
  if (!fs.existsSync(directory)) return
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === '__integration__' || entry.name === 'node_modules') continue
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      collectFiles(entryPath, accept, root, output)
      continue
    }
    const relativePath = path.relative(root, entryPath).split(path.sep).join('/')
    if (entry.isFile() && accept(relativePath)) output.push({ path: relativePath, source: fs.readFileSync(entryPath, 'utf8') })
  }
}

export function listModuleRoots(repoRoot: string): string[] {
  const packagesRoot = path.join(repoRoot, 'packages')
  const roots: string[] = []
  for (const packageName of fs.readdirSync(packagesRoot).sort(compareCodeUnits)) {
    const modulesRoot = path.join(packagesRoot, packageName, 'src', 'modules')
    if (!fs.existsSync(modulesRoot)) continue
    for (const moduleName of fs.readdirSync(modulesRoot).sort(compareCodeUnits)) {
      const moduleRoot = path.join(modulesRoot, moduleName)
      if (fs.statSync(moduleRoot).isDirectory()) roots.push(moduleRoot)
    }
  }
  return roots
}

export function collectCoverageSources(repoRoot: string): Omit<CoverageInput, 'entries' | 'exemptions'> {
  const routeFiles: CoverageSourceFile[] = []
  const commandFiles: CoverageSourceFile[] = []
  const searchFiles: CoverageSourceFile[] = []
  const entityFiles: CoverageSourceFile[] = []
  for (const moduleRoot of listModuleRoots(repoRoot)) {
    collectFiles(path.join(moduleRoot, 'api'), (file) => file.endsWith('/route.ts'), repoRoot, routeFiles)
    collectFiles(path.join(moduleRoot, 'commands'), (file) => file.endsWith('.ts'), repoRoot, commandFiles)
    for (const [file, output] of [['search.ts', searchFiles], [path.join('data', 'entities.ts'), entityFiles]] as const) {
      const filePath = path.join(moduleRoot, file)
      if (fs.existsSync(filePath)) {
        output.push({ path: path.relative(repoRoot, filePath).split(path.sep).join('/'), source: fs.readFileSync(filePath, 'utf8') })
      }
    }
  }
  return { routeFiles, commandFiles, searchFiles, entityFiles }
}
