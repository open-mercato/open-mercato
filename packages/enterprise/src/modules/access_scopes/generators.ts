import type {
  GeneratorPlugin,
  GeneratorPluginEntry,
  GeneratorPluginValidationContext,
} from '@open-mercato/shared/modules/generators'

const DIMENSION_CODE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/
const CUSTOM_DIMENSION_PREFIX = 'custom.'
const NULL_POLICIES: ReadonlySet<string> = new Set(['deny', 'allow'])
const COMMAND_ACTIONS: ReadonlySet<string> = new Set(['create', 'update', 'delete'])
const TEAM_SOURCE_KINDS: ReadonlySet<string> = new Set(['owner_team', 'record_team', 'assignments'])
const FIELD_SENSITIVITIES: ReadonlySet<string> = new Set(['internal', 'confidential', 'restricted'])
const FIELD_NAME_PATTERN = /^(?:cf:[a-z0-9_]+|[a-z][a-z0-9_]*)$/
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/
const OPENERS: Readonly<Record<string, string>> = { '{': '}', '[': ']', '(': ')' }
const DEFINE_CALL_PATTERN = /\bdefine(Dimension|RestrictionBinding|RelationshipBinding|ParentBinding|FieldBinding|Route|CommandBinding)\s*\(/g
const STRING_CONSTANT_PATTERN = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])((?:\\.|(?!\2)[^\\\n])*)\2/g
const DECLARATIONS_EXPORT_PATTERN = /\bexport\s+(?:const|let|var)\s+accessScopes\b|\bexport\s+default\b|\bexport\s*\{[^}]*\b(?:accessScopes|default)\b[^}]*\}/

type DeclarationCall = { kind: string; moduleId: string; argument: string }

export type AccessScopeSourceIssue = { moduleId: string; message: string }

function skipString(source: string, start: number): number {
  const quote = source[start]
  let index = start + 1
  while (index < source.length && source[index] !== quote) index += source[index] === '\\' ? 2 : 1
  return index
}

function stripComments(source: string): string {
  let output = ''
  let index = 0
  while (index < source.length) {
    const character = source[index]
    if (character === '"' || character === "'" || character === '`') {
      const end = skipString(source, index)
      output += source.slice(index, end + 1)
      index = end + 1
    } else if (character === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
    } else if (character === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end < 0 ? source.length : end + 2
    } else {
      output += character
      index += 1
    }
  }
  return output
}

function findClosing(source: string, start: number): number {
  const stack: string[] = []
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]
    if (character === '"' || character === "'" || character === '`') {
      index = skipString(source, index)
    } else if (OPENERS[character]) {
      stack.push(OPENERS[character])
    } else if (character === stack[stack.length - 1]) {
      stack.pop()
      if (stack.length === 0) return index
    }
  }
  return -1
}

function readObjectLiteral(argument: string): string | null {
  const trimmed = argument.trim()
  if (!trimmed.startsWith('{')) return null
  const end = findClosing(trimmed, 0)
  return end === trimmed.length - 1 ? trimmed.slice(1, -1) : null
}

function topLevelText(body: string): string {
  let output = ''
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]
    if (character === '"' || character === "'" || character === '`') {
      const end = skipString(body, index)
      output += end > index
        ? `${character}${' '.repeat(end - index - 1)}${body[end]}`
        : character
      index = end
    } else if (OPENERS[character]) {
      const end = findClosing(body, index)
      if (end < 0) return output
      output += `${character}${' '.repeat(end - index - 1)}${body[end]}`
      index = end
    } else {
      output += character
    }
  }
  return output
}

function readProperty(body: string, key: string): string | null {
  const flat = topLevelText(body)
  const match = new RegExp(`(?:^|[\\s,])${key}\\s*:\\s*`).exec(flat)
  if (!match) return null
  const start = match.index + match[0].length
  let end = start
  while (end < flat.length && flat[end] !== ',') {
    if (flat[end] === '"' || flat[end] === "'" || flat[end] === '`') end = skipString(flat, end)
    end += 1
  }
  return body.slice(start, end).trim()
}

function readObjectEntries(body: string): Array<{ key: string; value: string }> {
  const flat = topLevelText(body)
  const entries: Array<{ key: string; value: string }> = []
  let start = 0
  for (let index = 0; index <= flat.length; index += 1) {
    const character = flat[index]
    if (character === '"' || character === "'" || character === '`') {
      index = skipString(flat, index)
      continue
    }
    if (index < flat.length && character !== ',') continue
    const segment = body.slice(start, index).trim()
    start = index + 1
    if (!segment) continue
    const separator = topLevelText(segment).indexOf(':')
    if (separator < 0) {
      entries.push({ key: segment, value: '' })
      continue
    }
    const rawKey = segment.slice(0, separator).trim()
    const quoted = /^(['"])(.*)\1$/.exec(rawKey)
    entries.push({ key: quoted ? quoted[2] : rawKey, value: segment.slice(separator + 1).trim() })
  }
  return entries
}

function readStringList(expression: string | null, constants: ReadonlyMap<string, string>): string[] | null {
  if (!expression) return null
  const trimmed = expression.trim()
  if (!trimmed.startsWith('[') || findClosing(trimmed, 0) !== trimmed.length - 1) return null
  const values: string[] = []
  for (const entry of readObjectEntries(trimmed.slice(1, -1))) {
    if (entry.value !== '') return null
    const value = resolveString(entry.key, constants)
    if (value === null) return null
    values.push(value)
  }
  return values
}

function validateFieldBindingSource(
  moduleId: string,
  body: string,
  constants: ReadonlyMap<string, string>,
  report: (moduleId: string, message: string) => void,
): void {
  const entityId = resolveString(readProperty(body, 'entityId'), constants)
  const where = `Field binding${entityId ? ` on "${entityId}"` : ''}`
  const fieldsExpression = readProperty(body, 'fields')
  if (fieldsExpression === null) {
    report(moduleId, `${where} needs a fields list`)
  } else {
    const fields = readStringList(fieldsExpression, constants)
    if (fields !== null && fields.length === 0) report(moduleId, `${where} needs at least one field`)
    for (const field of fields ?? []) {
      if (!FIELD_NAME_PATTERN.test(field)) report(moduleId, `${where} names "${field}", which is neither a column name nor a cf:<key> custom field`)
    }
  }
  const derived = readProperty(body, 'derived')
  const derivedBody = derived ? readObjectLiteral(derived) : null
  if (derivedBody && !topLevelText(derivedBody).includes('...')) {
    for (const entry of readObjectEntries(derivedBody)) {
      const definition = readObjectLiteral(entry.value)
      if (definition === null || topLevelText(definition).includes('...')) continue
      const sources = definition ? readProperty(definition, 'derivedFrom') : null
      const list = sources ? readStringList(sources, constants) : null
      if (sources === null || (list !== null && list.length === 0)) {
        report(moduleId, `Computed field "${entry.key}"${entityId ? ` of "${entityId}"` : ''} has no derivedFrom sources`)
      }
    }
  }
  const readFeatureExpr = readProperty(body, 'readFeature')
  if (readFeatureExpr !== null) {
    const resolved = resolveString(readFeatureExpr, constants)
    if (resolved !== null && resolved.trim().length === 0) {
      report(moduleId, `${where} needs readFeature to be a non-empty feature id`)
    }
  }
  const sensitivity = readProperty(body, 'sensitivity')
  const sensitivityBody = sensitivity ? readObjectLiteral(sensitivity) : null
  if (sensitivityBody && !topLevelText(sensitivityBody).includes('...')) {
    for (const entry of readObjectEntries(sensitivityBody)) {
      const level = resolveString(entry.value, constants)
      if (level !== null && !FIELD_SENSITIVITIES.has(level)) {
        report(moduleId, `${where} gives "${entry.key}" sensitivity "${level}" (expected internal, confidential or restricted)`)
      }
    }
  }
}

function resolveString(expression: string | null, constants: ReadonlyMap<string, string>): string | null {
  if (!expression) return null
  const literal = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/.exec(expression)
  if (literal) return literal[2]
  if (IDENTIFIER_PATTERN.test(expression)) return constants.get(expression) ?? null
  return null
}

function readConstants(source: string): Map<string, string> {
  const constants = new Map<string, string>()
  for (const match of source.matchAll(STRING_CONSTANT_PATTERN)) constants.set(match[1], match[3])
  return constants
}

function readDeclarationCalls(moduleId: string, source: string): DeclarationCall[] {
  const calls: DeclarationCall[] = []
  for (const match of source.matchAll(DEFINE_CALL_PATTERN)) {
    const open = (match.index ?? 0) + match[0].length - 1
    const close = findClosing(source, open)
    if (close < 0) continue
    calls.push({ kind: match[1], moduleId, argument: source.slice(open + 1, close) })
  }
  return calls
}

export function validateAccessScopeDeclarationSources(entries: readonly GeneratorPluginEntry[]): AccessScopeSourceIssue[] {
  const issues: AccessScopeSourceIssue[] = []
  const report = (moduleId: string, message: string) => issues.push({ moduleId, message })
  const parsed = entries.map((entry) => {
    const source = stripComments(entry.readSource())
    if (!DECLARATIONS_EXPORT_PATTERN.test(source)) {
      report(entry.moduleId, `${entry.sourceFile} exports neither "accessScopes" nor a default declarations object`)
    }
    return { constants: readConstants(source), calls: readDeclarationCalls(entry.moduleId, source) }
  })

  const dimensionOwners = new Map<string, string>()
  let everyDimensionKnown = true
  for (const { constants, calls } of parsed) {
    for (const call of calls.filter((candidate) => candidate.kind === 'Dimension')) {
      const body = readObjectLiteral(call.argument)
      const code = body ? resolveString(readProperty(body, 'code'), constants) : null
      if (code === null) {
        everyDimensionKnown = false
        continue
      }
      if (!DIMENSION_CODE_PATTERN.test(code)) report(call.moduleId, `Dimension code "${code}" is not a lowercase dotted identifier`)
      else if (code.startsWith(CUSTOM_DIMENSION_PREFIX)) report(call.moduleId, `Dimension code "${code}" uses the reserved "${CUSTOM_DIMENSION_PREFIX}" prefix`)
      const owner = dimensionOwners.get(code)
      if (owner) report(call.moduleId, `Dimension "${code}" is already declared by module "${owner}"`)
      else dimensionOwners.set(code, call.moduleId)
    }
  }

  const routePaths = new Set<string>()
  const relationshipOwners = new Map<string, string>()
  for (const { constants, calls } of parsed) {
    for (const call of calls) {
      const body = readObjectLiteral(call.argument)
      if (!body || topLevelText(body).includes('...')) continue
      if (call.kind === 'RestrictionBinding') {
        const dimension = resolveString(readProperty(body, 'dimension'), constants)
        if (dimension !== null && everyDimensionKnown && !dimensionOwners.has(dimension)) {
          report(call.moduleId, `Restriction binding names undeclared dimension "${dimension}"`)
        }
        const via = readProperty(body, 'via')
        if ((readProperty(body, 'column') !== null) === (via !== null)) {
          report(call.moduleId, `Restriction binding${dimension ? ` for "${dimension}"` : ''} must declare exactly one of column or via`)
        }
        const viaBody = via ? readObjectLiteral(via) : null
        if (viaBody && !topLevelText(viaBody).includes('...')
          && ['extensionEntityId', 'field', 'joinOn'].some((key) => readProperty(viaBody, key) === null)) {
          report(call.moduleId, 'Restriction binding has an incomplete via (extensionEntityId, field and joinOn are required)')
        }
        const nullPolicy = resolveString(readProperty(body, 'nullPolicy'), constants)
        if (nullPolicy !== null && !NULL_POLICIES.has(nullPolicy)) {
          report(call.moduleId, `Restriction binding has nullPolicy "${nullPolicy}" (expected "deny" or "allow")`)
        }
        if (via !== null && readProperty(body, 'derive') !== null) {
          report(call.moduleId, `Restriction binding${dimension ? ` for "${dimension}"` : ''} declares derive on a via binding (derive applies to column bindings only)`)
        }
      } else if (call.kind === 'RelationshipBinding') {
        const entityId = resolveString(readProperty(body, 'entityId'), constants)
        const team = readProperty(body, 'team')
        const teamBody = team ? readObjectLiteral(team) : null
        const teamKind = teamBody ? resolveString(readProperty(teamBody, 'kind'), constants) : null
        if (teamKind !== null && !TEAM_SOURCE_KINDS.has(teamKind)) {
          report(call.moduleId, `Relationship binding has an unknown team source "${teamKind}" (expected owner_team, record_team or assignments)`)
        }
        if (readProperty(body, 'owner') === null && readProperty(body, 'assignee') === null && team === null) {
          report(call.moduleId, `Relationship binding${entityId ? ` on "${entityId}"` : ''} needs owner or assignee columns, or the assignments team source`)
        }
        if (entityId !== null) {
          const owner = relationshipOwners.get(entityId)
          if (owner) report(call.moduleId, `Relationship binding for "${entityId}" is already declared by module "${owner}"`)
          else relationshipOwners.set(entityId, call.moduleId)
        }
      } else if (call.kind === 'ParentBinding') {
        const parent = readProperty(body, 'parent')
        const parentBody = parent ? readObjectLiteral(parent) : null
        if (!parent || (parentBody && !topLevelText(parentBody).includes('...')
          && (readProperty(parentBody, 'entityId') === null || readProperty(parentBody, 'column') === null))) {
          report(call.moduleId, 'Parent binding needs parent.entityId and parent.column')
        }
      } else if (call.kind === 'FieldBinding') {
        validateFieldBindingSource(call.moduleId, body, constants, report)
      } else if (call.kind === 'Route') {
        const routePath = resolveString(readProperty(body, 'path'), constants)
        const idParam = resolveString(readProperty(body, 'idParam'), constants)
        if (routePath === null) continue
        if (!routePath.startsWith('/api/') || (idParam !== null && !routePath.includes(`[${idParam}]`))) {
          report(call.moduleId, `Route "${routePath}" must start with /api/ and contain its idParam segment "[${idParam ?? ''}]"`)
        } else if (routePaths.has(routePath)) {
          report(call.moduleId, `Route "${routePath}" is declared more than once`)
        }
        routePaths.add(routePath)
      } else if (call.kind === 'CommandBinding') {
        const action = resolveString(readProperty(body, 'action'), constants)
        if (action !== null && !COMMAND_ACTIONS.has(action)) report(call.moduleId, `Command declaration has an unknown action "${action}"`)
      }
    }
  }
  return issues
}

function validateAccessScopeDeclarationEntries({ pluginId, entries }: GeneratorPluginValidationContext): void {
  const issues = validateAccessScopeDeclarationSources(entries)
  if (issues.length === 0) return
  throw new Error(`[internal] ${pluginId}: invalid access scope declarations:\n${issues.map((issue) => `  - [${issue.moduleId}] ${issue.message}`).join('\n')}`)
}

const accessScopeDeclarationsPlugin: GeneratorPlugin = {
  id: 'access_scopes.declarations',
  required: true,
  validate: validateAccessScopeDeclarationEntries,
  conventionFile: 'data/access-scopes.ts',
  importPrefix: 'ACCESS_SCOPES_DECLARATIONS',
  configExpr: (importName: string, moduleId: string) =>
    `{ moduleId: '${moduleId}', declarations: ((${importName} as Record<string, unknown>).accessScopes ?? (${importName} as Record<string, unknown>).default ?? {}) as AccessScopeDeclarations }`,
  outputFileName: 'access-scopes.generated.ts',
  buildOutput: ({ importSection, entriesLiteral }) => `// AUTO-GENERATED by mercato generate registry
import type { AccessScopeDeclarationEntry, AccessScopeDeclarations } from '@open-mercato/enterprise/modules/access_scopes/lib/declarations'
${importSection ? `${importSection}\n` : ''}
export const accessScopeDeclarationEntries: AccessScopeDeclarationEntry[] = [
${entriesLiteral ? `  ${entriesLiteral}\n` : ''}]
`,
  bootstrapRegistration: {
    entriesExportName: 'accessScopeDeclarationEntries',
    registrationImports: [
      "import { registerAccessScopeDeclarationEntries } from '@open-mercato/enterprise/modules/access_scopes/lib/registry'",
    ],
    buildCall: (entries: string) => `registerAccessScopeDeclarationEntries(${entries})`,
  },
}

export const generatorPlugins: GeneratorPlugin[] = [accessScopeDeclarationsPlugin]

export default generatorPlugins
