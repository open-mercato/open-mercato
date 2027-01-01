import { createLogger } from '@open-mercato/shared/lib/logger'

/**
 * Code Mode Tools
 *
 * Two meta-tools that replace all individual API/schema/module tools:
 * - search: Query the OpenAPI spec + entity graph programmatically
 * - execute: Make API calls via a sandboxed api.request() wrapper
 *
 * The AI writes JavaScript that runs in a node:vm sandbox with injected globals.
 */

import { z } from 'zod'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { registerMcpTool } from './tool-registry'
import type { AiToolDefinition, McpToolContext } from './types'
import { createSandbox, DEFAULT_MAX_OUTPUT_SIZE_BYTES } from './sandbox'
import { truncateResult } from './truncate'
import { applyContextScopeToQuery, applyContextScopeToBody } from './scope-injection'
import { hasRequiredFeatures } from './auth'
import { getApiEndpoints, getRawOpenApiSpec, type ApiEndpoint } from './api-endpoint-index'
import {
  getCachedEntityGraph,
  inferModuleFromEntity,
  type EntityGraph,
} from './entity-graph'
import {
  lookupSearchCache,
  storeSearchResult,
  buildMemoryContext,
  buildSearchLabel,
  incrementToolCallCount,
} from './session-memory'
import { fetchWithTimeout, resolveTimeoutMs } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

const logger = createLogger('ai_assistant').child({ component: 'codemode' })

const DEFAULT_AI_API_REQUEST_TIMEOUT_MS = 30_000

function resolveAiApiRequestTimeoutMs(): number {
  const raw = process.env.AI_API_REQUEST_TIMEOUT_MS
  const parsed = raw ? Number.parseInt(raw, 10) : undefined
  return resolveTimeoutMs(parsed, DEFAULT_AI_API_REQUEST_TIMEOUT_MS)
}

/**
 * Cached spec object combining OpenAPI paths + entity schemas.
 */
let cachedCodeModeSpec: Record<string, unknown> | null = null

/**
 * Cached TypeScript type stubs for common CRUD endpoints.
 * Keyed by the enabled module set and the OpenAPI paths.
 */
let cachedCommonTypes: {
  moduleKey: string
  paths: unknown
  text: string
} | null = null

export const CODE_MODE_REQUIRED_FEATURES = ['ai_assistant.view'] as const

/**
 * Build the merged spec object for the search tool.
 */
async function getCodeModeSpec(): Promise<Record<string, unknown>> {
  if (cachedCodeModeSpec) return cachedCodeModeSpec

  const rawSpec = await getRawOpenApiSpec()
  const graph = getCachedEntityGraph()

  const paths = (rawSpec?.paths ?? {}) as Record<string, Record<string, unknown>>
  const entitySchemas = graph ? buildEntitySchemas(graph) : []

  const spec: Record<string, unknown> = {
    paths,
    info: rawSpec?.info,
    components: rawSpec?.components,
    entitySchemas,
  }

  // --- Helper functions injected into sandbox ---

  /**
   * spec.findEndpoints(keyword) — find all endpoints matching a keyword.
   * Returns compact list: [{ path, methods }]
   */
  spec.findEndpoints = (keyword: string) => {
    const kw = keyword.toLowerCase()
    return Object.entries(paths)
      .filter(([path]) => path.toLowerCase().includes(kw))
      .map(([path, methods]) => ({
        path,
        methods: Object.keys(methods).filter((m) => m !== 'parameters'),
      }))
  }

  /**
   * spec.describeEndpoint(path, method) — compact endpoint profile with working example.
   * Returns: { path, method, summary, requiredFields, optionalFields, nestedCollections, example, relatedEndpoints, relatedEntity }
   * For full schema access, use: spec.paths[path][method].requestBody
   */
  spec.describeEndpoint = (path: string, method: string) => {
    const pathObj = paths[path] as Record<string, unknown> | undefined
    if (!pathObj) return null

    const endpoint = pathObj[method.toLowerCase()] as Record<string, unknown> | undefined
    if (!endpoint) return null

    // Extract requestBody JSON Schema
    const bodySchema = extractRequestBodySchema(endpoint)
    const bodyProps = (bodySchema?.properties ?? {}) as Record<string, Record<string, unknown>>
    const bodyRequired = (bodySchema?.required ?? []) as string[]

    // Split fields into required (with types) vs optional (names only)
    const requiredFields: Array<{ name: string; type: string; format?: string }> = []
    const optionalFields: string[] = []
    const nestedCollections: Array<{
      field: string
      type: string
      requiredFields: Array<{ name: string; type: string }>
      commonFields: string[]
    }> = []

    for (const [name, prop] of Object.entries(bodyProps)) {
      const propType = (prop.type as string) || 'string'

      // Detect nested array collections (e.g. lines, items, addresses)
      if (propType === 'array' && prop.items && (prop.items as Record<string, unknown>).type === 'object') {
        const itemSchema = prop.items as Record<string, unknown>
        const itemProps = (itemSchema.properties ?? {}) as Record<string, Record<string, unknown>>
        const itemRequired = (itemSchema.required ?? []) as string[]

        const nestedRequired = itemRequired.map((n) => ({
          name: n,
          type: ((itemProps[n]?.type as string) || 'string'),
        }))

        // Common fields: first few non-required fields that are likely user-provided
        const nestedOptional = Object.keys(itemProps).filter((n) => !itemRequired.includes(n))
        const commonFields = nestedOptional.slice(0, 6)

        nestedCollections.push({
          field: name,
          type: 'array',
          requiredFields: nestedRequired,
          commonFields,
        })
        continue
      }

      if (bodyRequired.includes(name)) {
        const field: { name: string; type: string; format?: string } = { name, type: propType }
        if (prop.format) field.format = prop.format as string
        requiredFields.push(field)
      } else {
        optionalFields.push(name)
      }
    }

    // Generate minimal working example from required fields + nested collections
    const example: Record<string, unknown> = {}
    for (const field of requiredFields) {
      example[field.name] = generatePlaceholder(field.type, field.format)
    }
    for (const collection of nestedCollections) {
      const itemExample: Record<string, unknown> = {}
      for (const field of collection.requiredFields) {
        itemExample[field.name] = generatePlaceholder(field.type)
      }
      // Add first 2 common fields to the example
      for (const name of collection.commonFields.slice(0, 2)) {
        itemExample[name] = '<value>'
      }
      example[collection.field] = [itemExample]
    }

    // Find related endpoints sharing the same module prefix
    const segments = path.replace('/api/', '').split('/')
    const moduleSegment = segments[0]
    const resourceName = segments[1] || segments[0]
    const modulePrefix = `/api/${moduleSegment}/`
    const relatedEndpoints = Object.entries(paths)
      .filter(([p]) => p.startsWith(modulePrefix) && p !== path && !p.includes('{'))
      .map(([p, methods]) => ({
        path: p,
        methods: Object.keys(methods as Record<string, unknown>).filter((m) => m !== 'parameters'),
      }))
      .slice(0, 8)

    // Compact entity: className + relationship summary
    const resourceNorm = resourceName.replace(/-/g, '_')
    const resourceSingular = resourceNorm.endsWith('s') ? resourceNorm.slice(0, -1) : resourceNorm
    const moduleSingular = moduleSegment.endsWith('s') ? moduleSegment.slice(0, -1) : moduleSegment
    const prefixedTable = `${moduleSingular}_${resourceNorm}`

    const entity = entitySchemas.find((e: Record<string, unknown>) => {
      const table = ((e.tableName as string) || '').toLowerCase()
      const cls = ((e.className as string) || '').toLowerCase()
      const mod = ((e.module as string) || '').toLowerCase()
      if (table === resourceNorm || table === prefixedTable) return true
      if (cls.includes(moduleSingular) && cls.includes(resourceSingular)) return true
      if (mod === moduleSegment && cls.includes(resourceSingular)) return true
      if (cls === resourceSingular || cls.includes(resourceSingular)) return true
      return false
    }) || null

    let relatedEntity: string | null = null
    if (entity) {
      const ent = entity as Record<string, unknown>
      const rels = (ent.relationships as Array<{ relationship: string; target: string }>) || []
      const relSummary = rels.map((r) => `${r.relationship}: ${r.target}`).join(', ')
      relatedEntity = `${ent.className}${relSummary ? ` (${relSummary})` : ''}`
    }

    // GET endpoints: include query parameters compactly
    const parameters = method.toLowerCase() === 'get'
      ? (endpoint.parameters as Array<Record<string, unknown>> || [])
          .filter((p) => p.in === 'query')
          .map((p) => p.name as string)
      : undefined

    return {
      path,
      method: method.toUpperCase(),
      summary: endpoint.summary || endpoint.description,
      ...(parameters && parameters.length > 0 ? { queryParams: parameters } : {}),
      ...(requiredFields.length > 0 ? { requiredFields } : {}),
      ...(optionalFields.length > 0 ? { optionalFields } : {}),
      ...(nestedCollections.length > 0 ? { nestedCollections } : {}),
      ...(Object.keys(example).length > 0 ? { example } : {}),
      ...(relatedEndpoints.length > 0 ? { relatedEndpoints } : {}),
      relatedEntity,
    }
  }

  /**
   * spec.describeEntity(keyword) — find entity by keyword and return its full schema.
   * Returns: { className, tableName, module, fields, relationships }
   */
  spec.describeEntity = (keyword: string) => {
    const kw = keyword.toLowerCase()
    return entitySchemas.find((e: Record<string, unknown>) => {
      const cls = (e.className as string || '').toLowerCase()
      const table = (e.tableName as string || '').toLowerCase()
      return cls.includes(kw) || table.includes(kw)
    }) || null
  }

  cachedCodeModeSpec = spec
  return spec
}

/**
 * Extract the JSON Schema from an OpenAPI endpoint's requestBody.
 * Handles the common `content['application/json'].schema` path.
 */
function extractRequestBodySchema(
  endpoint: Record<string, unknown>
): Record<string, unknown> | null {
  const requestBody = endpoint.requestBody as Record<string, unknown> | undefined
  if (!requestBody) return null

  const content = requestBody.content as Record<string, Record<string, unknown>> | undefined
  if (!content) return null

  const jsonContent = content['application/json']
  if (!jsonContent) return null

  return (jsonContent.schema as Record<string, unknown>) || null
}

/**
 * Generate a placeholder value for a given JSON Schema type.
 */
function generatePlaceholder(type: string, format?: string): unknown {
  if (format === 'uuid' || format === 'objectId') return '<uuid>'
  if (format === 'date-time' || format === 'date') return '<date>'
  if (format === 'email') return '<email>'
  switch (type) {
    case 'string': return '<string>'
    case 'number':
    case 'integer': return 0
    case 'boolean': return false
    case 'array': return []
    default: return '<value>'
  }
}

/**
 * Common CRUD endpoints to pre-generate types for.
 * These are the endpoints the agent uses most and where debug spirals happen.
 */
type CommonExampleModule = 'catalog' | 'customers' | 'sales'

const COMMON_ENDPOINTS: Array<{ moduleId: CommonExampleModule; path: string; method: string; typeName: string }> = [
  { moduleId: 'sales', path: '/api/sales/quotes', method: 'post', typeName: 'CreateQuote' },
  { moduleId: 'sales', path: '/api/sales/orders', method: 'post', typeName: 'CreateOrder' },
  { moduleId: 'sales', path: '/api/sales/invoices', method: 'post', typeName: 'CreateInvoice' },
  { moduleId: 'customers', path: '/api/customers/companies', method: 'post', typeName: 'CreateCompany' },
  { moduleId: 'customers', path: '/api/customers/people', method: 'post', typeName: 'CreatePerson' },
  { moduleId: 'customers', path: '/api/customers/deals', method: 'post', typeName: 'CreateDeal' },
  { moduleId: 'catalog', path: '/api/catalog/products', method: 'post', typeName: 'CreateProduct' },
  { moduleId: 'customers', path: '/api/customers/companies', method: 'put', typeName: 'UpdateCompany' },
  { moduleId: 'customers', path: '/api/customers/people', method: 'put', typeName: 'UpdatePerson' },
  { moduleId: 'sales', path: '/api/sales/quotes', method: 'put', typeName: 'UpdateQuote' },
]

/**
 * Generate TypeScript-like type stubs from the OpenAPI spec for common endpoints.
 * This runs once at startup and injects types into the execute tool description
 * so the LLM sees the correct payload shape without needing to call describeEndpoint.
 */
async function generateCommonTypes(): Promise<string> {
  const rawSpec = await getRawOpenApiSpec()
  if (!rawSpec?.paths) return ''

  const registryAvailable = hasEnabledModulesRegistry()
  const enabledModules: Record<CommonExampleModule, boolean> = {
    catalog: !registryAvailable || isModuleEnabled('catalog'),
    customers: !registryAvailable || isModuleEnabled('customers'),
    sales: !registryAvailable || isModuleEnabled('sales'),
  }
  const moduleKey = JSON.stringify(enabledModules)
  if (cachedCommonTypes?.moduleKey === moduleKey && cachedCommonTypes.paths === rawSpec.paths) {
    return cachedCommonTypes.text
  }

  const paths = rawSpec.paths as Record<string, Record<string, unknown>>
  const typeLines: string[] = ['Available types for api.request() body:\n']

  for (const { moduleId, path, method, typeName } of COMMON_ENDPOINTS) {
    if (!enabledModules[moduleId]) continue
    const pathObj = paths[path] as Record<string, unknown> | undefined
    if (!pathObj) continue

    const endpoint = pathObj[method] as Record<string, unknown> | undefined
    if (!endpoint) continue

    const bodySchema = extractRequestBodySchema(endpoint)
    if (!bodySchema?.properties) continue

    const typeStr = schemaToTypeString(
      typeName,
      bodySchema,
      `${method.toUpperCase()} ${path}`,
    )
    if (typeStr) typeLines.push(typeStr)
  }

  const text = typeLines.length > 1 ? typeLines.join('\n') : ''
  cachedCommonTypes = { moduleKey, paths: rawSpec.paths, text }
  logger.debug('Generated common type stubs', { count: typeLines.length - 1 })
  return text
}

/**
 * Convert a JSON Schema object to a compact TypeScript-like type string.
 * Produces a single-line or multi-line type declaration the LLM can use directly.
 */
function schemaToTypeString(
  typeName: string,
  schema: Record<string, unknown>,
  comment: string,
): string | null {
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (!props) return null

  const required = new Set((schema.required as string[]) || [])

  // Skip internal fields that the sandbox injects automatically
  const skipFields = new Set(['tenantId', 'organizationId'])

  const fields: string[] = []
  const nestedTypes: string[] = []

  for (const [name, prop] of Object.entries(props)) {
    if (skipFields.has(name)) continue
    if (!prop || typeof prop !== 'object') continue

    const isRequired = required.has(name)
    const optMark = isRequired ? '' : '?'

    // Detect nested array of objects → extract as separate type
    if (
      prop.type === 'array' &&
      prop.items &&
      (prop.items as Record<string, unknown>).type === 'object'
    ) {
      const itemTypeName = `${typeName}${capitalize(singularize(name))}`
      const itemSchema = prop.items as Record<string, unknown>
      const nestedType = schemaToTypeString(itemTypeName, itemSchema, '')
      if (nestedType) nestedTypes.push(nestedType)
      fields.push(`${name}${optMark}: ${itemTypeName}[]`)
      continue
    }

    const propType = resolvePropertyType(prop)
    fields.push(`${name}${optMark}: ${propType}`)
  }

  if (fields.length === 0) return null

  const commentLine = comment ? `// ${comment}\n` : ''
  const nested = nestedTypes.length > 0 ? nestedTypes.join('\n') + '\n' : ''
  return `${nested}${commentLine}type ${typeName} = { ${fields.join('; ')} }`
}

/**
 * Resolve a JSON Schema property to a compact TypeScript type string.
 */
function resolvePropertyType(prop: Record<string, unknown>): string {
  // Handle anyOf (nullable types)
  if (prop.anyOf && Array.isArray(prop.anyOf)) {
    const variants = (prop.anyOf as Array<Record<string, unknown> | null>).filter(
      (s): s is Record<string, unknown> => s != null,
    )
    const nonNull = variants.filter((s) => s.type !== 'null')
    if (nonNull.length === 1) {
      return resolvePropertyType(nonNull[0]) + ' | null'
    }
    if (nonNull.length > 1) {
      return nonNull.map((s) => resolvePropertyType(s)).join(' | ')
    }
  }

  // Handle enum
  if (prop.enum && Array.isArray(prop.enum)) {
    return (prop.enum as string[]).map((v) => `'${v}'`).join(' | ')
  }

  const type = prop.type as string
  const format = prop.format as string | undefined

  if (type === 'array') {
    const items = prop.items as Record<string, unknown> | undefined
    if (items) return `${resolvePropertyType(items)}[]`
    return 'unknown[]'
  }

  if (type === 'object') return 'object'

  if (format === 'uuid') return 'string /*uuid*/'
  if (format === 'date-time') return 'string /*ISO date*/'
  if (format === 'date') return 'string /*date*/'
  if (format === 'email') return 'string /*email*/'

  switch (type) {
    case 'string': return 'string'
    case 'number':
    case 'integer': return 'number'
    case 'boolean': return 'boolean'
    default: return 'unknown'
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function singularize(s: string): string {
  if (s.endsWith('ies')) return s.slice(0, -3) + 'y'
  if (s.endsWith('ses')) return s.slice(0, -2)
  if (s.endsWith('s') && !s.endsWith('ss')) return s.slice(0, -1)
  return s
}

/**
 * Format a 400 API error response into a human-readable fix instruction.
 * Parses Zod-style validation errors and produces a concise message the LLM can act on.
 */
function formatValidationError(data: unknown): string {
  if (!data || typeof data !== 'object') {
    return `Validation error: ${JSON.stringify(data)}`
  }

  // Raw Zod v4 array format: [{ expected, code, path, message }]
  if (Array.isArray(data)) {
    const issues = data as Array<Record<string, unknown>>
    const parts = issues.slice(0, 5).map((issue) => {
      const path = Array.isArray(issue.path) ? issue.path.join('.') : ''
      const msg = issue.message as string || `expected ${issue.expected}` || issue.code as string || 'invalid'
      return path ? `${path}: ${msg}` : msg
    })
    if (parts.length > 0) {
      return `Validation failed — ${parts.join('; ')}. Fix the listed fields and retry.`
    }
  }

  const obj = data as Record<string, unknown>

  // Zod v4 flat format: { fieldErrors: { field: [messages] }, formErrors: [messages] }
  if (obj.fieldErrors && typeof obj.fieldErrors === 'object') {
    const fieldErrors = obj.fieldErrors as Record<string, string[]>
    const parts: string[] = []
    for (const [field, messages] of Object.entries(fieldErrors)) {
      if (Array.isArray(messages) && messages.length > 0) {
        parts.push(`${field}: ${messages[0]}`)
      }
    }
    const formErrors = obj.formErrors as string[] | undefined
    if (Array.isArray(formErrors) && formErrors.length > 0) {
      parts.push(formErrors[0])
    }
    if (parts.length > 0) {
      return `Validation failed — ${parts.join('; ')}. Fix the listed fields and retry.`
    }
  }

  // Zod v3 format: { issues: [{ path: [...], message, code }] }
  if (obj.issues && Array.isArray(obj.issues)) {
    const issues = obj.issues as Array<Record<string, unknown>>
    const parts = issues.slice(0, 5).map((issue) => {
      const path = Array.isArray(issue.path) ? issue.path.join('.') : ''
      const msg = issue.message as string || issue.code as string || 'invalid'
      return path ? `${path}: ${msg}` : msg
    })
    return `Validation failed — ${parts.join('; ')}. Fix the listed fields and retry.`
  }

  // Our API error format: { error: string, details: ... }
  if (obj.error && typeof obj.error === 'string') {
    const details = obj.details
    if (details && typeof details === 'object') {
      return formatValidationError(details)
    }
    return obj.error
  }

  // Generic: { message: string }
  if (obj.message && typeof obj.message === 'string') {
    return obj.message
  }

  // Fallback: compact JSON
  const json = JSON.stringify(data)
  if (json.length > 500) {
    return `Validation error (truncated): ${json.slice(0, 500)}...`
  }
  return `Validation error: ${json}`
}

/**
 * Build entity schema array from the entity graph.
 */
function buildEntitySchemas(graph: EntityGraph) {
  return graph.nodes.map((node) => {
    const relationships = graph.edges
      .filter((edge) => edge.source === node.className)
      .map((edge) => ({
        relationship: edge.relationship,
        target: edge.target,
        property: edge.property,
        nullable: edge.nullable,
      }))

    return {
      className: node.className,
      tableName: node.tableName,
      module: inferModuleFromEntity(node.className, node.tableName),
      fields: node.properties,
      relationships,
    }
  })
}

/** Maximum api.request() calls allowed per execute() run, regardless of method. */
export const CODE_MODE_MAX_API_CALLS = 50
/** Maximum mutation (non-GET/HEAD/OPTIONS) api.request() calls allowed per execute() run. */
export const CODE_MODE_MAX_MUTATION_CALLS = 20

/** Maximum concurrent Code Mode sandbox executions across the whole process. */
export const CODE_MODE_MAX_CONCURRENT_GLOBAL = 8
/** Maximum concurrent Code Mode sandbox executions per tenant. */
export const CODE_MODE_MAX_CONCURRENT_PER_TENANT = 4
/** Maximum concurrent Code Mode sandbox executions per user within a tenant. */
export const CODE_MODE_MAX_CONCURRENT_PER_USER = 2
/** Global slots kept available for tenants currently holding zero active slots. */
export const CODE_MODE_RESERVED_IDLE_TENANT_SLOTS = 2
/** Default max time (ms) an idle tenant waits in the fair queue when global slots are full. */
export const CODE_MODE_SLOT_WAIT_TIMEOUT_MS = 3_000
/** Maximum total queued idle-tenant requests waiting for a global Code Mode slot. */
export const CODE_MODE_MAX_WAIT_QUEUE = 32
/** Maximum queued requests per tenant waiting for a global Code Mode slot. */
export const CODE_MODE_MAX_WAITERS_PER_TENANT = 2

export type CodeModeSlotIdentityContext = Pick<
  McpToolContext,
  'tenantId' | 'userId' | 'requesterUserId' | 'apiKeyUserId' | 'apiKeyId' | 'principalApiKeyId'
>

export interface CodeModeConcurrencyLimits {
  global?: number
  perTenant?: number
  perUser?: number
  reservedForIdleTenants?: number
  waitTimeoutMs?: number
  maxWaitQueue?: number
  maxWaitersPerTenant?: number
}

export type CodeModeSlotRejectionReason = 'global' | 'tenant' | 'user' | 'reserved'

export interface CodeModeSlotAcquisition {
  acquired: boolean
  reason?: CodeModeSlotRejectionReason
  release: () => void
}

export interface CodeModeSlotWaitOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface CodeModeConcurrencySnapshot {
  global: number
  tenants: Record<string, number>
  users: Record<string, number>
}

interface CodeModeSlotWaiter {
  tenantKey: string
  userKey: string
  signal?: AbortSignal
  settled: boolean
  resolve: (acquisition: CodeModeSlotAcquisition) => void
  cleanup: () => void
}

const MAX_SLOT_WAIT_TIMEOUT_MS = 2_147_483_647

function normalizeLimit(
  value: number | undefined,
  fallback: number,
  min: number,
  max?: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const clamped = Math.max(min, Math.floor(value))
  return max !== undefined ? Math.min(clamped, max) : clamped
}

function normalizeSlotKey(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Derive stable tenant and per-user concurrency bucket keys from an MCP tool context.
 * User-bound API keys share the owner's per-user bucket so creating multiple keys
 * cannot multiply a user's concurrent sandbox slots.
 */
export function resolveCodeModeSlotKeys(
  ctx: CodeModeSlotIdentityContext
): { tenantKey: string; userKey: string } {
  const tenantKey = normalizeSlotKey(ctx.tenantId) ?? 'no-tenant'
  const resolvedUserId =
    normalizeSlotKey(ctx.requesterUserId) ??
    normalizeSlotKey(ctx.apiKeyUserId) ??
    normalizeSlotKey(ctx.userId)
  if (resolvedUserId) {
    return { tenantKey, userKey: `${tenantKey}:user:${resolvedUserId}` }
  }
  const resolvedApiKeyId =
    normalizeSlotKey(ctx.apiKeyId) ??
    normalizeSlotKey(ctx.principalApiKeyId)
  if (resolvedApiKeyId) {
    return { tenantKey, userKey: `${tenantKey}:key:${resolvedApiKeyId}` }
  }
  return { tenantKey, userKey: `${tenantKey}:user:anonymous` }
}

/**
 * Create a fair concurrency slot limiter shared by Code Mode tools (`search` and `execute`).
 * Enforces per-user, per-tenant, idle-tenant headroom, and global process caps so a few
 * busy users or tenants cannot exhaust all sandbox execution slots for other tenants.
 */
export function createCodeModeConcurrencyLimiter(limits: CodeModeConcurrencyLimits = {}) {
  const maxGlobal = normalizeLimit(limits.global, CODE_MODE_MAX_CONCURRENT_GLOBAL, 1)
  const maxPerTenant = normalizeLimit(limits.perTenant, CODE_MODE_MAX_CONCURRENT_PER_TENANT, 1)
  const maxPerUser = normalizeLimit(limits.perUser, CODE_MODE_MAX_CONCURRENT_PER_USER, 1)
  const requestedReserved = normalizeLimit(
    limits.reservedForIdleTenants,
    CODE_MODE_RESERVED_IDLE_TENANT_SLOTS,
    0,
  )
  const reservedForIdleTenants = Math.min(requestedReserved, Math.max(0, maxGlobal - 1))
  const burstCeiling = maxGlobal - reservedForIdleTenants
  const defaultWaitTimeoutMs = normalizeLimit(
    limits.waitTimeoutMs,
    CODE_MODE_SLOT_WAIT_TIMEOUT_MS,
    0,
    MAX_SLOT_WAIT_TIMEOUT_MS,
  )
  const maxWaitQueue = normalizeLimit(limits.maxWaitQueue, CODE_MODE_MAX_WAIT_QUEUE, 0)
  const maxWaitersPerTenant = normalizeLimit(
    limits.maxWaitersPerTenant,
    CODE_MODE_MAX_WAITERS_PER_TENANT,
    0,
  )

  let activeGlobal = 0
  let generation = 0
  const activeByTenant = new Map<string, number>()
  const activeByUser = new Map<string, number>()
  const waitQueuesByTenant = new Map<string, CodeModeSlotWaiter[]>()
  const waitOrder: string[] = []
  let totalQueued = 0

  function getRejectionReason(
    tenantKey: string,
    userKey: string,
  ): CodeModeSlotRejectionReason | null {
    const userActive = activeByUser.get(userKey) ?? 0
    if (userActive >= maxPerUser) return 'user'
    const tenantActive = activeByTenant.get(tenantKey) ?? 0
    if (tenantActive >= maxPerTenant) return 'tenant'
    if (activeGlobal >= maxGlobal) return 'global'
    if (reservedForIdleTenants > 0 && tenantActive > 0 && activeGlobal >= burstCeiling) {
      return 'reserved'
    }
    return null
  }

  function allocateSlot(tenantKey: string, userKey: string): () => void {
    const slotGeneration = generation
    const tenantActive = activeByTenant.get(tenantKey) ?? 0
    const userActive = activeByUser.get(userKey) ?? 0
    activeGlobal += 1
    activeByTenant.set(tenantKey, tenantActive + 1)
    activeByUser.set(userKey, userActive + 1)

    let released = false
    return () => {
      if (released || slotGeneration !== generation) return
      released = true
      activeGlobal = Math.max(0, activeGlobal - 1)

      const nextTenant = (activeByTenant.get(tenantKey) ?? 1) - 1
      if (nextTenant <= 0) activeByTenant.delete(tenantKey)
      else activeByTenant.set(tenantKey, nextTenant)

      const nextUser = (activeByUser.get(userKey) ?? 1) - 1
      if (nextUser <= 0) activeByUser.delete(userKey)
      else activeByUser.set(userKey, nextUser)

      drainWaitQueue()
    }
  }

  function drainWaitQueue(): void {
    if (waitOrder.length === 0 || activeGlobal >= maxGlobal) return
    let scanned = 0
    while (waitOrder.length > 0 && activeGlobal < maxGlobal && scanned < waitOrder.length) {
      const tenantKey = waitOrder.shift()!
      const bucket = waitQueuesByTenant.get(tenantKey)
      if (!bucket || bucket.length === 0) {
        waitQueuesByTenant.delete(tenantKey)
        continue
      }

      while (bucket.length > 0 && (bucket[0].settled || bucket[0].signal?.aborted)) {
        const stale = bucket.shift()!
        totalQueued = Math.max(0, totalQueued - 1)
        if (!stale.settled) {
          stale.settled = true
          stale.cleanup()
          stale.resolve({ acquired: false, reason: 'global', release: () => {} })
        }
      }

      if (bucket.length === 0) {
        waitQueuesByTenant.delete(tenantKey)
        continue
      }

      const eligibleIndex = bucket.findIndex((entry) => {
        if (entry.settled || entry.signal?.aborted) return false
        return getRejectionReason(entry.tenantKey, entry.userKey) === null
      })

      if (eligibleIndex === -1) {
        waitOrder.push(tenantKey)
        scanned += 1
        continue
      }

      const [winner] = bucket.splice(eligibleIndex, 1)
      totalQueued = Math.max(0, totalQueued - 1)
      if (bucket.length === 0) {
        waitQueuesByTenant.delete(tenantKey)
      } else {
        waitOrder.push(tenantKey)
      }

      winner.settled = true
      winner.cleanup()
      const release = allocateSlot(winner.tenantKey, winner.userKey)
      winner.resolve({ acquired: true, release })
      scanned = 0
    }
  }

  function acquire(ctx: CodeModeSlotIdentityContext): CodeModeSlotAcquisition {
    const { tenantKey, userKey } = resolveCodeModeSlotKeys(ctx)
    const rejectionReason = getRejectionReason(tenantKey, userKey)
    if (rejectionReason !== null) {
      return { acquired: false, reason: rejectionReason, release: () => {} }
    }
    return {
      acquired: true,
      release: allocateSlot(tenantKey, userKey),
    }
  }

  function acquireOrWait(
    ctx: CodeModeSlotIdentityContext,
    options: CodeModeSlotWaitOptions = {},
  ): Promise<CodeModeSlotAcquisition> {
    const immediate = acquire(ctx)
    if (immediate.acquired) {
      return Promise.resolve(immediate)
    }

    const signal = options.signal
    const timeoutMs = normalizeLimit(
      options.timeoutMs,
      defaultWaitTimeoutMs,
      0,
      MAX_SLOT_WAIT_TIMEOUT_MS,
    )
    if (
      immediate.reason !== 'global' ||
      timeoutMs <= 0 ||
      maxWaitQueue <= 0 ||
      maxWaitersPerTenant <= 0
    ) {
      return Promise.resolve(immediate)
    }
    if (signal?.aborted) {
      return Promise.resolve({ acquired: false, reason: 'global', release: () => {} })
    }

    const { tenantKey, userKey } = resolveCodeModeSlotKeys(ctx)
    if ((activeByTenant.get(tenantKey) ?? 0) > 0) {
      return Promise.resolve(immediate)
    }

    const existingBucket = waitQueuesByTenant.get(tenantKey)
    if (totalQueued >= maxWaitQueue || (existingBucket?.length ?? 0) >= maxWaitersPerTenant) {
      return Promise.resolve(immediate)
    }

    return new Promise<CodeModeSlotAcquisition>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const onAbort = () => cancelWaiter()

      const entry: CodeModeSlotWaiter = {
        tenantKey,
        userKey,
        signal,
        settled: false,
        resolve,
        cleanup: () => {
          if (timer !== null) {
            clearTimeout(timer)
            timer = null
          }
          if (signal) {
            signal.removeEventListener('abort', onAbort)
          }
        },
      }

      const cancelWaiter = () => {
        if (entry.settled) return
        entry.settled = true
        entry.cleanup()
        const bucket = waitQueuesByTenant.get(tenantKey)
        if (bucket) {
          const index = bucket.indexOf(entry)
          if (index !== -1) {
            bucket.splice(index, 1)
            totalQueued = Math.max(0, totalQueued - 1)
          }
          if (bucket.length === 0) {
            waitQueuesByTenant.delete(tenantKey)
            const orderIndex = waitOrder.indexOf(tenantKey)
            if (orderIndex !== -1) {
              waitOrder.splice(orderIndex, 1)
            }
          }
        }
        entry.resolve({ acquired: false, reason: 'global', release: () => {} })
      }

      const bucket = existingBucket ?? []
      if (!existingBucket) {
        waitQueuesByTenant.set(tenantKey, bucket)
        waitOrder.push(tenantKey)
      }
      bucket.push(entry)
      totalQueued += 1

      timer = setTimeout(cancelWaiter, timeoutMs)
      timer.unref?.()
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  return {
    acquire,
    acquireOrWait,

    getSnapshot(): CodeModeConcurrencySnapshot {
      return {
        global: activeGlobal,
        tenants: Object.fromEntries(activeByTenant),
        users: Object.fromEntries(activeByUser),
      }
    },

    reset(): void {
      generation += 1
      activeGlobal = 0
      activeByTenant.clear()
      activeByUser.clear()
      const pendingTenants = Array.from(waitQueuesByTenant.values())
      waitQueuesByTenant.clear()
      waitOrder.length = 0
      totalQueued = 0
      for (const bucket of pendingTenants) {
        for (const entry of bucket) {
          if (entry.settled) continue
          entry.settled = true
          entry.cleanup()
          entry.resolve({ acquired: false, reason: 'global', release: () => {} })
        }
      }
    },
  }
}

const codeModeConcurrencyLimiter = createCodeModeConcurrencyLimiter()

/**
 * Inspect active Code Mode concurrency slots (primarily for diagnostics and tests).
 */
export function getCodeModeConcurrencySnapshot(): CodeModeConcurrencySnapshot {
  return codeModeConcurrencyLimiter.getSnapshot()
}

/**
 * Reset active Code Mode concurrency slots (for test teardown).
 */
export function resetCodeModeConcurrencySlots(): void {
  codeModeConcurrencyLimiter.reset()
}

/**
 * Register a Code Mode tool through the typed definition so the optional
 * metadata (`isMutation`, `isDestructive`) survives registration — the MCP
 * `tools/list` annotations are derived from those flags.
 */
function registerCodeModeTool(tool: AiToolDefinition<{ code: string }>): void {
  registerMcpTool(tool, { moduleId: 'codemode' })
}

/**
 * Load and register the two Code Mode tools.
 * Generates TypeScript type stubs for common endpoints at startup.
 * @returns Number of tools registered (always 2)
 */
export async function loadCodeModeTools(): Promise<number> {
  const commonTypes = await generateCommonTypes()
  registerSearchTool()
  registerExecuteTool(commonTypes)
  return 2
}

/**
 * search — Query the OpenAPI spec and entity graph programmatically.
 */
function registerSearchTool(): void {
  registerCodeModeTool(
    {
      name: 'search',
      isMutation: false,
      description: `Query the OpenAPI spec and entity schemas. READ-ONLY, no side effects.
Globals: spec.findEndpoints(keyword), spec.describeEndpoint(path, method), spec.describeEntity(keyword), spec.paths, spec.entitySchemas.
Use BEFORE execute to learn endpoint schemas for CREATE/UPDATE. Use the request types already listed by execute when they cover the operation.`,
      inputSchema: z.object({
        code: z
          .string()
          .describe(
            'An async arrow function that queries spec, e.g. async () => spec.findEndpoints("companies")'
          ),
      }),
      requiredFeatures: [...CODE_MODE_REQUIRED_FEATURES],
      handler: async (input: { code: string }, ctx: McpToolContext) => {
        logger.debug('search tool invoked', { codeChars: input.code.length })

        // Check session memory for cached result
        if (ctx.sessionId) {
          const cached = lookupSearchCache(ctx.sessionId, input.code)
          if (cached) {
            logger.debug('search tool cache hit', { label: cached.label })
            const memoryContext = buildMemoryContext(ctx.sessionId)
            return {
              success: true,
              result: cached.result,
              fromCache: true,
              _memoryContext: memoryContext,
            }
          }

          // Enforce tool call limit
          const { count, exceeded } = incrementToolCallCount(ctx.sessionId)
          if (exceeded) {
            logger.warn('search tool call limit exceeded', { count })
            return {
              success: false,
              error: 'Tool call limit exceeded. Summarize what you know and respond to the user.',
            }
          }
        }

        const slot = await codeModeConcurrencyLimiter.acquireOrWait(ctx, { signal: ctx.abortSignal })
        if (!slot.acquired) {
          logger.warn('search tool rejected due to concurrency limit', { reason: slot.reason })
          return { success: false, error: 'Search is busy. Retry shortly.' }
        }
        if (ctx.abortSignal?.aborted) {
          slot.release()
          logger.warn('search tool aborted before sandbox execution')
          return { success: false, error: 'Search is busy. Retry shortly.' }
        }
        const result = await (async () => {
          try {
            const spec = await getCodeModeSpec()
            return await createSandbox({ spec }).execute(input.code)
          } finally {
            slot.release()
          }
        })()

        if (result.error) {
          logger.info('search tool errored', { durationMs: result.durationMs, err: result.error })
          return {
            success: false,
            error: result.error,
            logs: result.logs,
            durationMs: result.durationMs,
          }
        }

        const truncated = truncateResult(result.result)
        logger.info('search tool succeeded', { durationMs: result.durationMs, resultChars: truncated.length })

        // Store in session memory
        if (ctx.sessionId) {
          const label = buildSearchLabel(input.code)
          storeSearchResult(ctx.sessionId, input.code, truncated, label)
        }

        const memoryContext = ctx.sessionId ? buildMemoryContext(ctx.sessionId) : undefined
        return {
          success: true,
          result: truncated,
          logs: result.logs,
          durationMs: result.durationMs,
          _memoryContext: memoryContext,
        }
      },
    }
  )
}

/**
 * execute — Run JavaScript that can make API calls via api.request().
 */
function registerExecuteTool(commonTypes: string): void {
  const typesBlock = commonTypes
    ? `\n\n${commonTypes}`
    : ''

  registerCodeModeTool(
    {
      name: 'execute',
      // api.request() reaches every documented endpoint, including POST/PUT/DELETE,
      // so the tool is neither read-only nor guaranteed non-destructive. It is
      // intentionally exempt from prepareMutation: arbitrary sandbox code cannot
      // provide the structured before/after preview that approval flow requires.
      isMutation: true,
      isDestructive: true,
      mcp: { approvalMode: 'refuse', explicitDirectOnly: true },
      description: `Make API calls. Returns JSON.
Globals: api.request({ method, path, query?, body? }) → { success, statusCode, data }, context { tenantId, organizationId, userId }.
RULES: For FIND/LIST → GET only (1 call). For UPDATE → PUT to collection path with id in BODY. NEVER PUT/POST/DELETE unless user explicitly asked to change data. Before ANY write operation (POST/PUT/DELETE), you MUST use the AskUserQuestion tool to get explicit user confirmation. Do NOT just ask in text — use the tool so execution pauses until the user responds.${typesBlock}`,
      inputSchema: z.object({
        code: z
          .string()
          .describe(
            'Async arrow function that calls api.request with a documented path. Use GET for reads. For updates, use PUT on the collection path with the record id in the request body.'
          ),
      }),
      requiredFeatures: [...CODE_MODE_REQUIRED_FEATURES],
      handler: async (input: { code: string }, ctx: McpToolContext) => {
        logger.debug('execute tool invoked', { codeChars: input.code.length, userId: ctx.userId || 'unknown' })

        // Enforce tool call limit
        if (ctx.sessionId) {
          const { count, exceeded } = incrementToolCallCount(ctx.sessionId)
          if (exceeded) {
            logger.warn('execute tool call limit exceeded', { count })
            return {
              success: false,
              error: 'Tool call limit exceeded. Summarize what you know and respond to the user.',
            }
          }
        }

        const slot = await codeModeConcurrencyLimiter.acquireOrWait(ctx, { signal: ctx.abortSignal })
        if (!slot.acquired) {
          logger.warn('execute tool rejected due to concurrency limit', { reason: slot.reason })
          return { success: false, error: 'Execute is busy. Retry shortly.' }
        }
        if (ctx.abortSignal?.aborted) {
          slot.release()
          logger.warn('execute tool aborted before sandbox execution')
          return { success: false, error: 'Execute is busy. Retry shortly.' }
        }

        // Cap API calls for safety. The mutation cap is enforced against the
        // actually-observed HTTP method, not a static scan of the source — so a
        // dynamically-built method (e.g. 'PO' + 'ST') can never escape it.
        const maxApiCalls = CODE_MODE_MAX_API_CALLS
        let apiCallCount = 0
        let mutationCallCount = 0

        const result = await (async () => {
          const executionAbortController = new AbortController()
          try {
            const apiRequestFn = createApiRequestFn(
              ctx,
              (normalizedMethod) => {
                apiCallCount++
                if (apiCallCount > maxApiCalls) {
                  throw new Error(`API call limit exceeded (max ${maxApiCalls})`)
                }
                if (isUnsafeHttpMethod(normalizedMethod)) {
                  mutationCallCount++
                  if (mutationCallCount > CODE_MODE_MAX_MUTATION_CALLS) {
                    throw new Error(`Mutation API call limit exceeded (max ${CODE_MODE_MAX_MUTATION_CALLS})`)
                  }
                }
              },
              { signal: executionAbortController.signal }
            )

            const context = {
              tenantId: ctx.tenantId,
              organizationId: ctx.organizationId,
              userId: ctx.userId,
            }

            const sandbox = createSandbox(
              { api: { request: apiRequestFn }, context },
              { maxApiCalls, abortController: executionAbortController }
            )

            return await sandbox.execute(input.code)
          } finally {
            executionAbortController.abort()
            slot.release()
          }
        })()

        if (result.error) {
          logger.info('execute tool errored', { durationMs: result.durationMs, apiCalls: apiCallCount, err: result.error })
          return {
            success: false,
            error: result.error,
            logs: result.logs,
            durationMs: result.durationMs,
            apiCallCount,
          }
        }

        const truncated = truncateResult(result.result)
        logger.info('execute tool succeeded', { durationMs: result.durationMs, apiCalls: apiCallCount, resultChars: truncated.length })

        const memoryContext = ctx.sessionId ? buildMemoryContext(ctx.sessionId) : undefined
        return {
          success: true,
          result: truncated,
          logs: result.logs,
          durationMs: result.durationMs,
          apiCallCount,
          _memoryContext: memoryContext,
        }
      },
    }
  )
}

async function readResponseTextWithCap(
  response: Response,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const contentLengthHeader = response.headers?.get?.('content-length')
  if (contentLengthHeader) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel?.()
      return { ok: false, error: `API response exceeded maximum size of ${maxBytes} bytes` }
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            await reader.cancel()
            return { ok: false, error: `API response exceeded maximum size of ${maxBytes} bytes` }
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
    return { ok: true, text: merged.toString('utf8') }
  }

  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, error: `API response exceeded maximum size of ${maxBytes} bytes` }
  }
  return { ok: true, text }
}

/**
 * Create the api.request() function for the execute sandbox.
 */
export function createApiRequestFn(
  ctx: McpToolContext,
  onCall: (normalizedMethod: string) => void,
  options?: { signal?: AbortSignal; maxResponseBytes?: number }
): (params: {
  method: string
  path: string
  query?: Record<string, string>
  body?: Record<string, unknown>
}) => Promise<unknown> {
  const baseUrl =
    process.env.NEXT_PUBLIC_API_BASE_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.APP_URL ||
    'http://localhost:3000'
  const expectedBaseOrigin = new URL(baseUrl).origin
  const maxResponseBytes = options?.maxResponseBytes ?? DEFAULT_MAX_OUTPUT_SIZE_BYTES

  return async (params) => {
    const { method, path, query, body } = params
    const callStart = Date.now()
    const normalizedMethod = String(method ?? '').toUpperCase()
    onCall(normalizedMethod)
    const rawPath = String(path ?? '')
    const authorization = await authorizeCodeModeApiRequest(ctx, normalizedMethod, rawPath)

    if (!authorization.allowed) {
      const callDuration = Date.now() - callStart
      logger.warn('api.request blocked by Code Mode RBAC', { method: normalizedMethod, path: rawPath, statusCode: authorization.statusCode, durationMs: callDuration })
      return {
        success: false,
        statusCode: authorization.statusCode,
        error: authorization.error,
        details: authorization.details,
      }
    }

    const apiPath = normalizeApiRequestPath(rawPath)
    let parsedUrl: URL
    try {
      parsedUrl = new URL(apiPath, baseUrl)
    } catch {
      return {
        success: false,
        statusCode: 403,
        error: `Code Mode rejected unsafe API path: ${normalizedMethod} ${rawPath}`,
      }
    }

    if (
      parsedUrl.origin !== expectedBaseOrigin
      || parsedUrl.pathname !== apiPath
      || parsedUrl.hash !== ''
      || parsedUrl.search !== ''
    ) {
      return {
        success: false,
        statusCode: 403,
        error: `Code Mode rejected unsafe API path: ${normalizedMethod} ${rawPath}`,
      }
    }

    // Build query parameters — scope is enforced from ctx for every method, not only
    // GET, so AI-supplied tenantId/organizationId can never survive (see scope-injection).
    const queryParams = applyContextScopeToQuery(query, ctx)

    for (const [key, value] of Object.entries(queryParams)) {
      parsedUrl.searchParams.set(key, value)
    }
    const url = parsedUrl.toString()

    // Build request body with context-enforced scope
    let requestBody: Record<string, unknown> | undefined
    if (['POST', 'PUT', 'PATCH'].includes(normalizedMethod)) {
      // Some routes accept a strict command payload and derive scope from
      // authentication. Keep the trusted headers and query, strip any scope
      // supplied in the body and never change their validation contract.
      const endpointPath = normalizeApiRequestPath(authorization.endpoint.path)
      const scopeFromRequest = normalizedMethod === 'POST' && (
        endpointPath === '/api/customers/company-identifiers/duplicates' ||
        endpointPath === '/api/customers/deals/reopen' ||
        matchApiEndpointPath('/api/customers/people/{id}/emails', endpointPath)
      )
      requestBody = applyContextScopeToBody(body, scopeFromRequest ? { tenantId: null, organizationId: null } : ctx)
    }

    // Build headers
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (ctx.apiKeySecret) headers['X-API-Key'] = ctx.apiKeySecret
    if (ctx.tenantId) headers['X-Tenant-Id'] = ctx.tenantId
    if (ctx.organizationId) headers['X-Organization-Id'] = ctx.organizationId

    // Execute request using host fetch (not sandbox)
    const response = await fetchWithTimeout(url, {
      method: normalizedMethod,
      headers,
      body: requestBody ? JSON.stringify(requestBody) : undefined,
      redirect: 'manual',
      timeoutMs: resolveAiApiRequestTimeoutMs(),
      ...(options?.signal ? { signal: options.signal } : {}),
    })

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      return {
        success: false,
        statusCode: response.status,
        error: `API redirect ${response.status} blocked`,
      }
    }

    const bodyRead = await readResponseTextWithCap(response, maxResponseBytes)
    if (!bodyRead.ok) {
      return {
        success: false,
        statusCode: 502,
        error: bodyRead.error,
      }
    }
    const responseText = bodyRead.text
    const data = tryParseJson(responseText)
    const callDuration = Date.now() - callStart

    if (!response.ok) {
      logger.debug('api.request completed with error status', { method: normalizedMethod, path: apiPath, status: response.status, durationMs: callDuration })

      // Format 400 validation errors into a clear fix instruction for the LLM
      if (response.status === 400) {
        return {
          success: false,
          statusCode: 400,
          error: formatValidationError(data),
        }
      }

      return {
        success: false,
        statusCode: response.status,
        error: `API error ${response.status}`,
        details: data,
      }
    }

    logger.debug('api.request completed', { method: normalizedMethod, path: apiPath, status: response.status, durationMs: callDuration, bytes: responseText.length })

    // Add mutation warning for non-GET calls
    if (!['GET', 'HEAD', 'OPTIONS'].includes(normalizedMethod)) {
      return {
        success: true,
        statusCode: response.status,
        data,
        _note: 'WRITE operation performed. Only do writes when user explicitly requested data modification.',
      }
    }

    return {
      success: true,
      statusCode: response.status,
      data,
    }
  }
}

type CodeModeApiAuthorization =
  | { allowed: true; endpoint: ApiEndpoint }
  | { allowed: false; statusCode: number; error: string; details?: Record<string, unknown> }

export async function authorizeCodeModeApiRequest(
  ctx: McpToolContext,
  method: string,
  path: string
): Promise<CodeModeApiAuthorization> {
  const normalizedMethod = method.toUpperCase()

  if (isUnsafeApiRequestPath(path)) {
    return {
      allowed: false,
      statusCode: 403,
      error: `Code Mode rejected unsafe API path: ${normalizedMethod} ${path}`,
    }
  }

  const normalizedPath = normalizeApiRequestPath(path)
  const endpoint = await findCodeModeApiEndpoint(normalizedMethod, normalizedPath)

  if (!endpoint) {
    return {
      allowed: false,
      statusCode: 403,
      error: `Code Mode cannot call undocumented API endpoint ${normalizedMethod} ${normalizedPath}`,
    }
  }

  const rbacService = resolveRbacService(ctx)
  const requiredFeatures = endpoint.requiredFeatures ?? []

  if (requiredFeatures.length > 0) {
    if (hasRequiredFeatures(requiredFeatures, ctx.userFeatures, ctx.isSuperAdmin, rbacService)) {
      return { allowed: true, endpoint }
    }

    return {
      allowed: false,
      statusCode: 403,
      error: `Insufficient permissions for ${normalizedMethod} ${normalizedPath}`,
      details: { requiredFeatures, operationId: endpoint.operationId },
    }
  }

  if (isUnsafeHttpMethod(normalizedMethod)) {
    return {
      allowed: false,
      statusCode: 403,
      error: `Code Mode cannot call mutation endpoint without declared required features: ${normalizedMethod} ${normalizedPath}`,
      details: { operationId: endpoint.operationId },
    }
  }

  return { allowed: true, endpoint }
}

function resolveRbacService(ctx: McpToolContext): RbacService | undefined {
  try {
    return ctx.container.resolve('rbacService') as RbacService
  } catch {
    return undefined
  }
}

async function findCodeModeApiEndpoint(
  method: string,
  path: string
): Promise<ApiEndpoint | null> {
  const endpoints = await getApiEndpoints()
  const exactMatch = endpoints.find((endpoint) => endpoint.method === method && endpoint.path === path)
  if (exactMatch) {
    return exactMatch
  }

  return endpoints.find((endpoint) => endpoint.method === method && matchApiEndpointPath(endpoint.path, path)) ?? null
}

export function matchApiEndpointPath(endpointPath: string, requestPath: string): boolean {
  const normalizedEndpointPath = normalizeApiRequestPath(endpointPath)
  const normalizedRequestPath = normalizeApiRequestPath(requestPath)

  if (normalizedEndpointPath === normalizedRequestPath) {
    return true
  }

  const endpointSegments = normalizedEndpointPath.split('/').filter(Boolean)
  const requestSegments = normalizedRequestPath.split('/').filter(Boolean)

  if (endpointSegments.length !== requestSegments.length) {
    return false
  }

  return endpointSegments.every((segment, index) => {
    if (isPathParameterSegment(segment)) {
      return requestSegments[index].length > 0
    }
    return segment === requestSegments[index]
  })
}

function normalizeApiRequestPath(path: string): string {
  const [rawPath] = path.split('?')
  const normalizedPath = rawPath.startsWith('/api')
    ? rawPath
    : `/api${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`

  if (normalizedPath.length > 1 && normalizedPath.endsWith('/')) {
    return normalizedPath.slice(0, -1)
  }

  return normalizedPath
}

const SINGLE_DOT_SEGMENTS = new Set(['.', '%2e'])
const DOUBLE_DOT_SEGMENTS = new Set(['..', '.%2e', '%2e.', '%2e%2e'])

/**
 * Rejects request paths that the WHATWG URL parser would rewrite before the
 * actual fetch (`..`/`.` path segments — including their percent-encoded forms
 * — backslashes, and percent-encoded separators). Code Mode authorizes the
 * literal path it was given, but `new URL()` collapses dot segments and
 * normalizes backslashes for http(s) URLs, so without this guard the wire
 * request can resolve to a different endpoint than the one that was authorized.
 */
export function isUnsafeApiRequestPath(path: string): boolean {
  const rawPath = String(path ?? '')
  if (rawPath.length === 0) {
    return true
  }

  // Reject ASCII control characters, whitespace, backslashes, query delimiters,
  // and URL fragments (`#`). Query params must be passed via `query` so scope
  // injection cannot be bypassed or dropped into a fragment (`AI-08`).
  if (/[\u0000-\u0020\u007f\\?#]/.test(rawPath)) {
    return true
  }

  // Reject percent-encoded separators, query delimiters, and fragment delimiters
  // that could desync segment-based RBAC from the WHATWG URL parser.
  if (/%(?:2f|5c|3f|23)/i.test(rawPath)) {
    return true
  }

  for (const segment of rawPath.split('/')) {
    const lowered = segment.toLowerCase()
    if (SINGLE_DOT_SEGMENTS.has(lowered) || DOUBLE_DOT_SEGMENTS.has(lowered)) {
      return true
    }
    try {
      const decoded = decodeURIComponent(segment)
      if (decoded === '.' || decoded === '..') {
        return true
      }
      if (/[\u0000-\u0020\u007f/\\?#]/.test(decoded)) {
        return true
      }
    } catch {
      return true
    }
  }

  return false
}

function isPathParameterSegment(segment: string): boolean {
  return (
    (segment.startsWith('{') && segment.endsWith('}')) ||
    (segment.startsWith('[') && segment.endsWith(']')) ||
    segment.startsWith(':')
  )
}

export function isUnsafeHttpMethod(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
