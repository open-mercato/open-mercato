import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAgentEffectiveTools, type AgentRegistryEntry } from '../../../lib/sdk/defineAgent'
import { getStaticAgent, resolveAgentRegistry } from '../../../lib/sdk/agentRegistry'
import { resolveAgentDefinitionSource } from '../../../lib/sdk/agentDefinitionSource'
import { getSkillEntry, ensureSkillsLoaded } from '../../../lib/sdk/defineSkill'
import { getAgentSkill } from '../../../lib/runtime/fileAgentSkills'
import { getAgentSettingRow } from '../../../lib/settings/agentSettings'
import { AGENT_ICON_NAMES, isAgentIconName } from '../../../data/agentIcons'
import { normalizeAgentTags } from '../../../data/agentTags'
import { agentTypeSchema } from '../../../data/validators'
import { integrityRuleListItemSchema, listIntegrityRules } from '../../../lib/guardrails/integrity/ruleList'
import { resolveIntegritySet } from '../../../lib/guardrails/integrity/integritySets'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isExplicitAllOrganizationsRequest } from '../../../lib/requestOrganization'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { loadInvokerAcl } from '../../../lib/access/agentInvokeAccess'
import { invokerFromAuth } from '../../../lib/access/invokeDenial'
import {
  agentPrincipalSummarySchema,
  loadAgentPrincipalStates,
  summarizeAgentPrincipal,
  type AgentPrincipalSummary,
} from '../../../lib/identity/agentPrincipalSummary'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
}

const skillDetailSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  instructions: z.string(),
  tools: z.array(z.string()),
})

const tokenizedFileSchema = z.object({ path: z.string(), tokens: z.number() })
const tokenUsageSchema = z.object({
  total: z.number(),
  self: z.number(),
  agent: z.number(),
  outcome: z.number(),
  skills: z.array(z.object({ id: z.string(), tokens: z.number(), files: z.array(tokenizedFileSchema) })),
  tools: z.array(z.object({ name: z.string(), path: z.string(), tokens: z.number() })),
  subAgents: z.array(z.object({ id: z.string(), tokens: z.number() })),
})

const agentDetailSchema = z.object({
  id: z.string(),
  moduleId: z.string(),
  resultKind: z.enum(['research', 'proposal', 'artifact']),
  // Declared type + effective action vocabulary — see the list route for the
  // null semantics (undeclared type, un-narrowed catalogue).
  agentType: agentTypeSchema.nullable(),
  allowedActions: z.array(z.string()).nullable(),
  runtime: z.enum(['native', 'external']),
  /** Registered runner key for `runtime: 'external'` agents; null otherwise. */
  externalRunner: z.string().nullable(),
  // Where the agent is authored (`file` = an agents/<id>/ directory, `ui` = DB-backed UI definition),
  // independent of the runtime it executes on — file and UI agents run natively by default.
  source: z.enum(['code', 'file', 'ui']),
  version: z.number().int().optional(),
  stale: z.boolean().optional(),
  staleReason: z.string().optional(),
  instructionsRedacted: z.boolean().optional(),
  sampleInput: z.unknown().optional(),
  tools: z.array(z.string()),
  /** Every tool a run may call: own, skill, delegation and file-skill tools. */
  effectiveTools: z.array(z.string()),
  skills: z.array(z.string()),
  acceptedMediaTypes: z.array(z.enum(['image', 'pdf', 'file'])),
  skillDetails: z.array(skillDetailSchema),
  subAgents: z.array(z.string()),
  label: z.string(),
  description: z.string(),
  icon: z.enum(AGENT_ICON_NAMES).nullable(),
  // Per-tenant operator tags, normalized; empty when untagged.
  tags: z.array(z.string()),
  // Settings-row version for optimistic locking on the icon picker and the tag
  // editor (they share the row); null when the tenant has never customised this
  // agent (no row yet).
  iconUpdatedAt: z.string().nullable(),
  instructions: z.string(),
  defaultProvider: z.string().nullable(),
  defaultModel: z.string().nullable(),
  loop: z.object({ maxSteps: z.number().optional() }).nullable(),
  // Baked token-usage estimate for file-defined agents; null otherwise.
  tokenUsage: tokenUsageSchema.nullable(),
  // Declared output-integrity rules (pipeline order; empty when none) and the
  // integrity set's content-hash version (null when the agent declares none).
  integrityRules: z.array(integrityRuleListItemSchema),
  integritySetVersion: z.string().nullable(),
  // The agent's principal summary (see the list route) — agents.manage holders
  // only; null when the agent has no principal.
  principal: agentPrincipalSummarySchema.optional(),
})

const errorSchema = z.object({ error: z.string() })

const AGENTS_MANAGE_FEATURE = 'agent_orchestrator.agents.manage'
const AGENTS_AUTHOR_FEATURE = 'agent_orchestrator.agents.author'

type RouteContext = { params: Promise<{ id: string }>; auth?: AuthContext | null }

async function loadPrincipalForManager(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  organizationId: string | null,
  entry: Pick<AgentRegistryEntry, 'id' | 'principal'>,
  isManager: boolean,
): Promise<AgentPrincipalSummary | undefined> {
  if (!isManager) return undefined
  const em = (container.resolve('em') as EntityManager).fork()
  const states = await loadAgentPrincipalStates(em, { tenantId: auth.tenantId ?? null, organizationId }, [entry.id])
  return summarizeAgentPrincipal(entry, states.get(entry.id))
}

export async function GET(req: Request, ctx: RouteContext) {
  const auth = ctx.auth ?? null
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { id } = await ctx.params
  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = scope?.selectionRejected ? null : (scope?.selectedId ?? null)
  const acl = await loadInvokerAcl(container, invokerFromAuth(auth), {
    tenantId: auth.tenantId ?? null,
    organizationId,
  })
  const isManager = authorizeFeatures([AGENTS_MANAGE_FEATURE], {
    grantedFeatures: acl.features,
    unrestricted: acl.isSuperAdmin,
  })
  const hasAuthor = authorizeFeatures([AGENTS_AUTHOR_FEATURE], {
    grantedFeatures: acl.features,
    unrestricted: acl.isSuperAdmin,
  })
  const [entry] = await Promise.all([
    auth.tenantId && organizationId
      ? resolveAgentRegistry(container).get(
          id,
          { tenantId: auth.tenantId, organizationId },
          { includeSensitive: hasAuthor, allowStale: true },
        )
      : getStaticAgent(id),
    ensureSkillsLoaded(),
  ])
  if (!entry) return NextResponse.json({ error: 'Agent not found' }, { status: 404 })

  // Tenant presentation overrides + the row's lock version (best-effort — never
  // fails the definition read).
  let icon: string | null = null
  let tags: string[] = []
  let iconUpdatedAt: string | null = null
  if (auth.tenantId) {
    try {
      const presentationOrgId = scope && !scope.selectionRejected && !(organizationId === null && isExplicitAllOrganizationsRequest(req))
        ? (resolveSingleOrganizationIdOrDeny(scope, auth) ?? null)
        : null
      const em = (container.resolve('em') as EntityManager).fork()
      const row = presentationOrgId
        ? await getAgentSettingRow(em, { tenantId: auth.tenantId, organizationId: presentationOrgId }, entry.id)
        : null
      if (row) {
        icon = isAgentIconName(row.icon) ? row.icon : null
        tags = normalizeAgentTags(row.tags)
        iconUpdatedAt = row.updatedAt.toISOString()
      }
    } catch {
      icon = null
      tags = []
      iconUpdatedAt = null
    }
  }
  const principal = await loadPrincipalForManager(container, auth, organizationId, entry, isManager)
  const skillDetails = entry.skills.map((skillId) => {
    const skill = getSkillEntry(skillId)
    if (skill) {
      return {
        id: skillId,
        label: skill.label,
        description: skill.description,
        instructions: skill.instructions,
        tools: skill.tools,
      }
    }
    // File-defined agents carry agent-local skills (their SKILL.md
    // content) in `fileAgentSkills`, NOT the in-process `defineSkill` registry —
    // so resolve those from there, else the drawer shows the empty-default fallback.
    const fileSkill = getAgentSkill(entry.id, skillId)
    return {
      id: skillId,
      label: skillId,
      description: '',
      instructions: fileSkill?.instructions ?? '',
      tools: fileSkill?.tools ?? [],
    }
  })
  const source = resolveAgentDefinitionSource(entry)
  const redactSensitive = source === 'ui' && !hasAuthor
  return NextResponse.json({
    id: entry.id,
    moduleId: entry.moduleId,
    resultKind: entry.resultKind,
    agentType: entry.agentType ?? null,
    allowedActions: entry.allowedActions ? [...entry.allowedActions] : null,
    runtime: entry.runtime,
    externalRunner: entry.externalRunner ?? null,
    source,
    ...(source === 'ui' && entry.version !== undefined ? { version: entry.version } : {}),
    ...(entry.stale ? { stale: true } : {}),
    ...(entry.staleReason ? { staleReason: entry.staleReason } : {}),
    ...(redactSensitive ? { instructionsRedacted: true } : {}),
    ...(source === 'ui' && hasAuthor && entry.sampleInput !== undefined ? { sampleInput: entry.sampleInput } : {}),
    tools: entry.tools,
    effectiveTools: resolveAgentEffectiveTools(entry),
    skills: entry.skills,
    acceptedMediaTypes: entry.acceptedMediaTypes ? [...entry.acceptedMediaTypes] : [],
    skillDetails,
    subAgents: entry.subAgents,
    label: entry.label,
    description: entry.description,
    icon,
    tags,
    iconUpdatedAt,
    instructions: redactSensitive ? '' : entry.instructions,
    defaultProvider: entry.defaultProvider ?? null,
    defaultModel: entry.defaultModel ?? null,
    loop: entry.loop ?? null,
    tokenUsage: entry.tokenUsage ?? null,
    integrityRules: listIntegrityRules(entry.integrity),
    integritySetVersion: resolveIntegritySet(entry)?.version ?? null,
    ...(principal !== undefined ? { principal } : {}),
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Get agent definition',
  methods: {
    GET: {
      summary: 'Get the full definition of a registered agent',
      description:
        'Returns the full in-module agent definition (id, module, result kind, tools, skills, instructions, provider/model, loop, declared integrity rules and integrity set version) for an agent declared via defineAgent. Callers holding agent_orchestrator.agents.manage also receive the principal summary (declared, provisioned and enabled in the selected organization, tool ACL mode, required flag, declared role features; null when the agent has no principal). Gated by agent_orchestrator.agents.view.',
      responses: [
        { status: 200, description: 'Agent definition', schema: agentDetailSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.view', schema: errorSchema },
        { status: 404, description: 'Unknown agent id', schema: errorSchema },
      ],
    },
  },
}
