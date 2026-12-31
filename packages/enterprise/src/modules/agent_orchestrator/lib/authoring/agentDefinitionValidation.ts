import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { resolveAclFeatureCatalogProviders, type AclFeatureCatalogItem } from '@open-mercato/shared/lib/auth/featureCatalog'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { llmProviderRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-registry'
import { AiTenantModelAllowlistRepository } from '@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiTenantModelAllowlistRepository'
import {
  intersectAllowlists,
  isProviderAllowedInEffective,
  isProviderModelAllowedInEffective,
  type EffectiveAllowlist,
  type TenantAllowlistSnapshot,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-allowlist'
import {
  isResourceLockEnabled,
  normalizeIsoToken,
  parseOptimisticLockEnv,
} from '@open-mercato/shared/lib/crud/optimistic-lock'
import { OPTIMISTIC_LOCK_ENV_VAR } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { AiAgentHttpCallSettings } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import type { AiAgentAcceptedMediaType } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import type { AgentDefinition, AgentDefinitionLifecycle, AgentDefinitionResultKind } from '../../data/entities'
import type { AgentType } from '../../data/validators'
import type { AgentAttachmentLimits, AgentFact } from '../sdk/defineAgent'
import type { JsonSchemaNode } from '../sdk/outcomeSchema'
import {
  AgentDefinitionCompileError,
  compileAgentDefinition,
  type AgentDefinitionCompileInput,
  type CompileAgentDefinitionDeps,
  type CompiledAgentDefinition,
} from '../sdk/compileAgentDefinition'
import { features as aoFeatures } from '../../acl'
import { AGENTS_AUTHOR_FEATURE } from './authoringConstants'

export { AGENTS_AUTHOR_FEATURE }

export const AGENT_DEFINITION_RESOURCE_KIND = 'agent_orchestrator.agent_definition' as const

export interface AgentDefinitionRecord {
  id: string
  agentId: string
  slug: string
  version: number
  lifecycle: AgentDefinitionLifecycle
  definitionHash: string
  label: string
  description: string
  agentType: AgentType
  resultKind: AgentDefinitionResultKind
  instructions: string
  tools: string[]
  skills: string[]
  allowedActions: string[] | null
  facts: AgentFact[] | null
  outcomeSchema: JsonSchemaNode
  defaultProvider: string | null
  defaultModel: string | null
  modelSettings: AiAgentHttpCallSettings | null
  maxSteps: number | null
  sampleInput: unknown | null
  requiredFeatures: string[]
  acceptedMediaTypes: AiAgentAcceptedMediaType[] | null
  attachmentLimits: AgentAttachmentLimits | null
  publishedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface AgentDefinitionSummary {
  agentId: string
  slug: string
  label: string
  description: string
  agentType: AgentType
  resultKind: AgentDefinitionResultKind
  publishedVersion: number | null
  draftVersion: number | null
  status: 'draft' | 'published' | 'published_with_draft' | 'archived'
  updatedAt: string
}

export interface CallerAclSnapshot {
  isSuperAdmin: boolean
  features: string[]
}

type RbacServiceLike = {
  loadAcl?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations?: string[] | null }>
  loadAclWithEntityManager?: (
    em: EntityManager,
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations?: string[] | null }>
  userHasAllFeatures?: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
  userHasAllFeaturesWithEntityManager?: (
    em: EntityManager,
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

const UUID_SCHEMA = z.string().uuid()

/**
 * Resolves the real user UUID for `created_by_user_id` / `published_by_user_id`.
 * Never stores raw `api_key:<id>` strings in UUID columns.
 */
export function resolveAuthorUserId(auth: AuthContext | null | undefined): string | null {
  if (!auth) return null
  const candidate = auth.userId ?? (auth.isApiKey ? null : auth.sub)
  if (typeof candidate !== 'string') return null
  return UUID_SCHEMA.safeParse(candidate).success ? candidate : null
}

/**
 * Resolves the principal ID used by `rbacService` (preserving `api_key:<id>`
 * when authenticated via an API key).
 */
export function resolveRbacPrincipalId(auth: AuthContext | null | undefined): string | null {
  if (!auth) return null
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub.trim()
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId.trim()
  return null
}

function toIso(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return new Date(0).toISOString()
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return null
}

export function normalizeStoredSampleInput(raw: unknown): unknown | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'string') {
    return parseDecryptedFieldValue(raw) ?? null
  }
  return raw
}

export function serializeAgentDefinitionRecord(row: AgentDefinition): AgentDefinitionRecord {
  return {
    id: row.id,
    agentId: row.agentId,
    slug: row.slug,
    version: row.version,
    lifecycle: row.lifecycle,
    definitionHash: row.definitionHash,
    label: row.label,
    description: row.description,
    agentType: row.agentType,
    resultKind: row.resultKind,
    instructions: row.instructions,
    tools: Array.isArray(row.tools) ? [...row.tools] : [],
    skills: Array.isArray(row.skills) ? [...row.skills] : [],
    allowedActions: Array.isArray(row.allowedActions) ? [...row.allowedActions] : null,
    facts: Array.isArray(row.facts) ? (row.facts as AgentFact[]) : null,
    outcomeSchema: (row.outcomeSchema ?? {}) as JsonSchemaNode,
    defaultProvider: row.defaultProvider ?? null,
    defaultModel: row.defaultModel ?? null,
    modelSettings: (row.modelSettings ?? null) as AiAgentHttpCallSettings | null,
    maxSteps: row.maxSteps ?? null,
    sampleInput: normalizeStoredSampleInput(row.sampleInput),
    requiredFeatures: Array.isArray(row.requiredFeatures) ? [...row.requiredFeatures] : [],
    acceptedMediaTypes:
      Array.isArray(row.acceptedMediaTypes) && row.acceptedMediaTypes.length > 0
        ? ([...row.acceptedMediaTypes] as AiAgentAcceptedMediaType[])
        : null,
    attachmentLimits:
      row.attachmentLimits && typeof row.attachmentLimits === 'object' && Object.keys(row.attachmentLimits).length > 0
        ? ({ ...row.attachmentLimits } as AgentAttachmentLimits)
        : null,
    publishedAt: toIsoOrNull(row.publishedAt),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  }
}

/**
 * Enforces that a valid `x-om-ext-optimistic-lock-expected-updated-at` header
 * is present when optimistic locking is enabled for `agent_orchestrator.agent_definition`.
 * Returns `428 agent_definition_version_required` when missing or invalid, and
 * bypasses cleanly when `OM_OPTIMISTIC_LOCK` disables locking for this resource.
 */
export function assertOptimisticLockHeaderPresent(
  request: Request | Headers | null | undefined,
  envValue?: string | null,
): string | null {
  const config = parseOptimisticLockEnv(
    envValue !== undefined ? envValue : process.env[OPTIMISTIC_LOCK_ENV_VAR],
  )
  if (!isResourceLockEnabled(config, AGENT_DEFINITION_RESOURCE_KIND)) {
    return null
  }
  const raw = readOptimisticLockExpected(request)
  const normalized = raw ? normalizeIsoToken(raw) : null
  if (!normalized) {
    throw new CrudHttpError(428, {
      error: 'Optimistic lock version header is required',
      code: 'agent_definition_version_required',
    })
  }
  return normalized
}

function reportValidationFallbackError(error: unknown, code: string): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code })
  } catch {
    // Telemetry failure must not abort fail-closed authoring checks.
  }
}

export async function loadCallerAcl(params: {
  container: AwilixContainer
  auth: AuthContext | null
  tenantId: string
  organizationId: string
  transactionalEm?: EntityManager | null
}): Promise<CallerAclSnapshot> {
  const principalId = resolveRbacPrincipalId(params.auth)
  if (!principalId) return { isSuperAdmin: false, features: [] }
  const rbac = tryResolveRbac(params.container)
  if (!rbac) return { isSuperAdmin: false, features: [] }
  const scope = { tenantId: params.tenantId, organizationId: params.organizationId }
  try {
    const acl =
      params.transactionalEm && typeof rbac.loadAclWithEntityManager === 'function'
        ? await rbac.loadAclWithEntityManager(params.transactionalEm, principalId, scope)
        : typeof rbac.loadAcl === 'function'
          ? await rbac.loadAcl(principalId, scope)
          : null
    if (!acl) return { isSuperAdmin: false, features: [] }
    if (
      !acl.isSuperAdmin &&
      Array.isArray(acl.organizations) &&
      !acl.organizations.includes(params.organizationId) &&
      !acl.organizations.includes('__all__')
    ) {
      return { isSuperAdmin: false, features: [] }
    }
    return {
      isSuperAdmin: acl.isSuperAdmin === true,
      features: Array.isArray(acl.features) ? acl.features : [],
    }
  } catch (error) {
    reportValidationFallbackError(error, 'agent_orchestrator.authoring_load_caller_acl_failed')
    return { isSuperAdmin: false, features: [] }
  }
}

export async function callerHasAuthorFeature(params: {
  container: AwilixContainer
  auth: AuthContext | null
  tenantId: string
  organizationId: string
  transactionalEm?: EntityManager | null
}): Promise<boolean> {
  const principalId = resolveRbacPrincipalId(params.auth)
  if (!principalId) return false
  const rbac = tryResolveRbac(params.container)
  if (!rbac) return false
  const scope = { tenantId: params.tenantId, organizationId: params.organizationId }
  try {
    if (params.transactionalEm && typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
      return await rbac.userHasAllFeaturesWithEntityManager(
        params.transactionalEm,
        principalId,
        [AGENTS_AUTHOR_FEATURE],
        scope,
      )
    }
    if (typeof rbac.userHasAllFeatures === 'function') {
      return await rbac.userHasAllFeatures(principalId, [AGENTS_AUTHOR_FEATURE], scope)
    }
    const acl = await loadCallerAcl(params)
    return authorizeFeatures([AGENTS_AUTHOR_FEATURE], {
      grantedFeatures: acl.features,
      unrestricted: acl.isSuperAdmin,
    })
  } catch (error) {
    reportValidationFallbackError(error, 'agent_orchestrator.authoring_check_author_feature_failed')
    return false
  }
}

function tryResolveRbac(container: AwilixContainer): RbacServiceLike | null {
  try {
    const resolved = container.resolve<RbacServiceLike>('rbacService', { allowUnregistered: true })
    return resolved ?? null
  } catch {
    return null
  }
}

export async function resolveEffectiveModelAllowlist(params: {
  em: EntityManager
  tenantId: string
  organizationId: string
  env?: Record<string, string | undefined>
}): Promise<{
  knownProviderIds: string[]
  effective: EffectiveAllowlist
  tenantSnapshot: TenantAllowlistSnapshot | null
}> {
  const knownProviderIds = llmProviderRegistry.list().map((provider) => provider.id)
  const repo = new AiTenantModelAllowlistRepository(params.em)
  const tenantSnapshot = await repo.getSnapshot({
    tenantId: params.tenantId,
    organizationId: params.organizationId,
  })
  const effective = intersectAllowlists(
    params.env ?? process.env,
    knownProviderIds,
    tenantSnapshot,
  )
  return { knownProviderIds, effective, tenantSnapshot }
}

export async function assertModelAllowlist(params: {
  em: EntityManager
  tenantId: string
  organizationId: string
  defaultProvider: string | null
  defaultModel: string | null
  env?: Record<string, string | undefined>
}): Promise<void> {
  if (!params.defaultProvider) return
  const { knownProviderIds, effective } = await resolveEffectiveModelAllowlist(params)
  const knownSet = new Set(knownProviderIds.map((id) => id.toLowerCase()))
  const providerKnown = knownSet.size === 0 || knownSet.has(params.defaultProvider.toLowerCase())
  if (!providerKnown || !isProviderAllowedInEffective(effective, params.defaultProvider)) {
    throw new CrudHttpError(400, {
      error: `Provider "${params.defaultProvider}" is not allowlisted for this organization`,
      code: 'provider_not_allowlisted',
      fieldErrors: { defaultProvider: ['Provider is not permitted by organization allowlist'] },
    })
  }
  if (
    params.defaultModel &&
    !isProviderModelAllowedInEffective(effective, params.defaultProvider, params.defaultModel)
  ) {
    throw new CrudHttpError(400, {
      error: `Model "${params.defaultModel}" is not allowlisted for provider "${params.defaultProvider}"`,
      code: 'model_not_allowlisted',
      fieldErrors: { defaultModel: ['Model is not permitted by organization allowlist'] },
    })
  }
}

/** Tenant-scoped ACL features contributed at runtime by registered catalog providers. */
export async function listProviderAclFeatures(params: {
  container: AwilixContainer
  tenantId: string
}): Promise<AclFeatureCatalogItem[]> {
  const items: AclFeatureCatalogItem[] = []
  let providers: ReturnType<typeof resolveAclFeatureCatalogProviders> = []
  try {
    providers = resolveAclFeatureCatalogProviders(params.container as never)
  } catch (error) {
    reportValidationFallbackError(error, 'agent_orchestrator.acl_feature_catalog_resolve_failed')
  }
  for (const provider of providers) {
    try {
      const listed = await provider.listFeatures({
        tenantId: params.tenantId,
        container: params.container as never,
      })
      for (const entry of Array.isArray(listed) ? listed : []) {
        if (typeof entry?.id === 'string' && entry.id.trim()) {
          items.push({ ...entry, id: entry.id.trim() })
        }
      }
    } catch (error) {
      reportValidationFallbackError(error, 'agent_orchestrator.acl_feature_catalog_provider_failed')
    }
  }
  return items
}

export async function loadDeclaredAclFeatures(params: {
  container: AwilixContainer
  em: EntityManager
  tenantId: string
}): Promise<Set<string>> {
  const declared = new Set<string>()
  for (const feature of aoFeatures) {
    declared.add(feature.id)
  }
  try {
    const modules = getModules()
    for (const mod of modules || []) {
      for (const feature of (mod as { features?: Array<{ id?: string }> }).features || []) {
        if (typeof feature?.id === 'string' && feature.id.trim()) {
          declared.add(feature.id.trim())
        }
      }
    }
  } catch {
    // Module registry may not be hydrated in isolated unit tests; AO features remain present.
  }
  for (const feature of await listProviderAclFeatures(params)) {
    declared.add(feature.id)
  }
  return declared
}

export function assertToolAclAntiEscalation(
  compiled: Pick<CompiledAgentDefinition, 'resolvedTools'>,
  callerAcl: CallerAclSnapshot,
): void {
  const subject = {
    grantedFeatures: callerAcl.features,
    unrestricted: callerAcl.isSuperAdmin,
  }
  const missing = new Set<string>()
  for (const tool of compiled.resolvedTools) {
    const required = Array.isArray(tool.requiredFeatures) ? tool.requiredFeatures : []
    for (const feature of required) {
      if (!authorizeFeatures([feature], subject)) {
        missing.add(feature)
      }
    }
  }
  if (missing.size > 0) {
    const missingFeatures = Array.from(missing).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    throw new CrudHttpError(403, {
      error: `Caller lacks required features for one or more attached tools/skills: ${missingFeatures.join(', ')}`,
      code: 'agent_definition_tool_acl_escalation',
      missingFeatures,
    })
  }
}

export async function assertRequiredFeaturesValidAndHeld(params: {
  container: AwilixContainer
  em: EntityManager
  tenantId: string
  requiredFeatures: readonly string[]
  callerAcl: CallerAclSnapshot
  declaredFeatures?: ReadonlySet<string>
}): Promise<void> {
  const declared = params.declaredFeatures ?? (await loadDeclaredAclFeatures(params))
  const unknown: string[] = []
  for (const feature of params.requiredFeatures) {
    if (!declared.has(feature)) {
      unknown.push(feature)
    }
  }
  if (unknown.length > 0) {
    throw new CrudHttpError(422, {
      error: `Unknown ACL feature(s) in requiredFeatures: ${unknown.join(', ')}`,
      code: 'agent_definition_unknown_feature',
      fieldErrors: { requiredFeatures: unknown.map((f) => `Unknown feature "${f}"`) },
    })
  }
  const subject = {
    grantedFeatures: params.callerAcl.features,
    unrestricted: params.callerAcl.isSuperAdmin,
  }
  const missing: string[] = []
  for (const feature of params.requiredFeatures) {
    if (!authorizeFeatures([feature], subject)) {
      missing.push(feature)
    }
  }
  if (missing.length > 0) {
    throw new CrudHttpError(403, {
      error: `Caller cannot declare requiredFeatures they do not hold: ${missing.join(', ')}`,
      code: 'agent_definition_feature_acl_escalation',
      missingFeatures: missing,
    })
  }
}

export interface ValidateAndCompileDefinitionParams {
  container: AwilixContainer
  em: EntityManager
  auth: AuthContext | null
  tenantId: string
  organizationId: string
  input: AgentDefinitionCompileInput
  /**
   * Optional pre-resolved caller ACL snapshot. When supplied (for example by
   * in-process authoring tools that already verified org membership and
   * `agent_orchestrator.agents.author`), skips re-querying `rbacService` via `auth`.
   */
  callerAcl?: CallerAclSnapshot
  transactionalEm?: EntityManager | null
  compileDeps?: CompileAgentDefinitionDeps
  declaredFeatures?: ReadonlySet<string>
  env?: Record<string, string | undefined>
}

/**
 * Full server-side authoring validation pipeline for save, publish, and redo:
 * 1. Pure compiler validation (`compileAgentDefinition`, mode `'authoring'`)
 * 2. Model allowlist check (`400 provider_not_allowlisted` / `model_not_allowlisted`)
 * 3. Creator tool/skill ACL anti-escalation (`403 agent_definition_tool_acl_escalation`)
 * 4. `requiredFeatures` declared-feature (`422`) and caller subset (`403`) check
 */
export async function validateAndCompileAgentDefinition(
  params: ValidateAndCompileDefinitionParams,
): Promise<CompiledAgentDefinition> {
  let compiled: CompiledAgentDefinition
  try {
    compiled = await compileAgentDefinition(params.input, {
      mode: 'authoring',
      includeSensitive: true,
      deps: params.compileDeps,
    })
  } catch (err) {
    if (err instanceof AgentDefinitionCompileError) {
      throw new CrudHttpError(err.status, {
        error: err.message.replace(/^\[internal\]\s*/, ''),
        code: err.code,
        ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}),
      })
    }
    throw err
  }

  await assertModelAllowlist({
    em: params.transactionalEm ?? params.em,
    tenantId: params.tenantId,
    organizationId: params.organizationId,
    defaultProvider: compiled.entry.defaultProvider ?? null,
    defaultModel: compiled.entry.defaultModel ?? null,
    env: params.env,
  })

  const callerAcl =
    params.callerAcl ??
    (await loadCallerAcl({
      container: params.container,
      auth: params.auth,
      tenantId: params.tenantId,
      organizationId: params.organizationId,
      transactionalEm: params.transactionalEm,
    }))

  assertToolAclAntiEscalation(compiled, callerAcl)

  await assertRequiredFeaturesValidAndHeld({
    container: params.container,
    em: params.transactionalEm ?? params.em,
    tenantId: params.tenantId,
    requiredFeatures: compiled.entry.requiredFeatures ?? [],
    callerAcl,
    declaredFeatures: params.declaredFeatures,
  })

  return compiled
}
