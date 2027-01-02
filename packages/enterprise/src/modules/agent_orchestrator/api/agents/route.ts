import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isExplicitAllOrganizationsRequest } from '../../lib/requestOrganization'
import { listStaticAgents, resolveAgentRegistry } from '../../lib/sdk/agentRegistry'
import { resolveAgentDefinitionSource } from '../../lib/sdk/agentDefinitionSource'
import { resolveAgentOutcomeJsonSchema } from '../../lib/sdk/agentOutcomeContract'
import { getAgentPresentationMaps } from '../../lib/settings/agentSettings'
import { AGENT_ICON_NAMES } from '../../data/agentIcons'
import { agentTypeSchema } from '../../data/validators'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import {
  isAgentInvocable,
  isAgentInvokeEnforcementEnabled,
  loadInvokerAcl,
  type InvokerAcl,
} from '../../lib/access/agentInvokeAccess'
import { invokerFromAuth } from '../../lib/access/invokeDenial'
import {
  agentPrincipalSummarySchema,
  loadAgentPrincipalStates,
  summarizeAgentPrincipal,
  type AgentPrincipalState,
} from '../../lib/identity/agentPrincipalSummary'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
}

const agentItemSchema = z.object({
  id: z.string(),
  resultKind: z.enum(['research', 'proposal', 'artifact']),
  // The DECLARED type (authoring fact). Null when the agent declares none —
  // never defaulted to `researcher`, which would invent a declaration.
  agentType: agentTypeSchema.nullable(),
  // The effective action vocabulary after `catalogue ∩ allowedActions`. Null when
  // the agent declared no narrowing (it may propose anything in the catalogue);
  // an empty array means nothing survived the intersection.
  allowedActions: z.array(z.string()).nullable(),
  runtime: z.enum(['native', 'external']),
  /** Registered runner key for `runtime: 'external'` agents; null otherwise. */
  externalRunner: z.string().nullable(),
  // Where the agent is authored (`file` = an agents/<id>/ directory, `ui` = DB-backed UI definition),
  // independent of the runtime it executes on — file and UI agents run natively by default.
  source: z.enum(['code', 'file', 'ui']),
  version: z.number().int().optional(),
  stale: z.boolean().optional(),
  tools: z.array(z.string()),
  skills: z.array(z.string()),
  acceptedMediaTypes: z.array(z.enum(['image', 'pdf', 'file'])),
  // Declared invoke features — returned to agents.manage holders only; feature
  // names are never echoed to other callers.
  requiredFeatures: z.array(z.string()).optional(),
  // The agent's principal (declared, provisioned and enabled in the selected
  // organization, tool ACL mode, fail-closed flag, declared role features) —
  // returned to agents.manage holders only; null when the agent has none.
  principal: agentPrincipalSummarySchema.optional(),
  invocable: z.boolean(),
  label: z.string(),
  description: z.string(),
  // Per-tenant presentation icon (lucide name) overriding the initials avatar
  // in the agents list / overview. Null when the tenant has not set one.
  icon: z.enum(AGENT_ICON_NAMES).nullable(),
  // Per-tenant operator tags, normalized. Empty when the tenant has not tagged
  // this agent; the registry list filters on them.
  tags: z.array(z.string()),
  // Optional per-agent example input for the Playground "Insert sample" button.
  sampleInput: z.unknown().optional(),
  // Optional OUTCOME JSON-Schema (the inner `data`/`proposal` shape, not the
  // envelope) so consumers can type what an agent returns without a second
  // fetch — the workflows INVOKE_AGENT editor builds its output-mapping source
  // picker from it. Absent for agents whose result schema is not the declared
  // envelope; consumers degrade to free text.
  outcomeSchema: z.record(z.string(), z.unknown()).optional(),
  // Optional declared Caseload facts (label + dot-path into run input/proposal payload/run output).
  facts: z
    .array(
      z.object({
        label: z.string(),
        source: z.enum(['input', 'payload', 'output']),
        path: z.string(),
        format: z.enum(['text', 'number', 'boolean', 'percent']).optional(),
      }),
    )
    .optional(),
})

const agentListResponseSchema = z.object({
  items: z.array(agentItemSchema),
})

const errorSchema = z.object({ error: z.string() })

const AGENTS_MANAGE_FEATURE = 'agent_orchestrator.agents.manage'

type HandlerContext = { auth?: AuthContext | null }

export async function GET(req: Request, ctx: HandlerContext = {}) {
  const auth = ctx.auth ?? null
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // Resolve container and organization scope once per request and reuse for
  // presentation overrides, scoped registry listing, ACL, and principal state.
  let container: Awaited<ReturnType<typeof createRequestContainer>> | null = null
  let scope: Awaited<ReturnType<typeof resolveOrganizationScopeForRequest>> | null = null
  let selectedOrganizationId: string | null = null
  let iconByAgent = new Map<string, string>()
  let tagsByAgent = new Map<string, string[]>()
  if (auth.tenantId) {
    container = await createRequestContainer()
    scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    selectedOrganizationId = scope?.selectionRejected ? null : (scope?.selectedId ?? null)
    // Per-tenant presentation overrides. Best-effort: a missing scope or a
    // settings read failure must not break the registry listing — agents still
    // render with their initials fallback and no tags.
    try {
      const presentationOrgId = scope && !scope.selectionRejected && !(selectedOrganizationId === null && isExplicitAllOrganizationsRequest(req))
        ? (resolveSingleOrganizationIdOrDeny(scope, auth) ?? null)
        : null
      if (presentationOrgId) {
        const em = (container.resolve('em') as EntityManager).fork()
        const maps = await getAgentPresentationMaps(em, { tenantId: auth.tenantId, organizationId: presentationOrgId })
        iconByAgent = maps.icons
        tagsByAgent = maps.tags
      }
    } catch {
      iconByAgent = new Map()
      tagsByAgent = new Map()
    }
  }

  const entries =
    auth.tenantId && selectedOrganizationId && container
      ? await resolveAgentRegistry(container).list({
          tenantId: auth.tenantId,
          organizationId: selectedOrganizationId,
        })
      : await listStaticAgents()
  const needsAcl = entries.some((entry) => (entry.requiredFeatures ?? []).length > 0 || Boolean(entry.principal))
  let acl: InvokerAcl | null = null
  let isManager = false
  let principalStates: Map<string, AgentPrincipalState> | null = null
  if (needsAcl) {
    const aclContainer = container ?? (await createRequestContainer())
    let organizationId = selectedOrganizationId
    if (!scope && !auth.tenantId) {
      const aclScope = await resolveOrganizationScopeForRequest({ container: aclContainer, auth, request: req })
      organizationId = aclScope?.selectionRejected ? null : (aclScope?.selectedId ?? null)
    }
    acl = await loadInvokerAcl(aclContainer, invokerFromAuth(auth), {
      tenantId: auth.tenantId ?? null,
      organizationId,
    })
    isManager = authorizeFeatures([AGENTS_MANAGE_FEATURE], { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin })
    if (isManager) {
      const em = (aclContainer.resolve('em') as EntityManager).fork()
      principalStates = await loadAgentPrincipalStates(
        em,
        { tenantId: auth.tenantId ?? null, organizationId },
        entries.map((entry) => entry.id),
      )
    }
  }
  const enforcementEnabled = isAgentInvokeEnforcementEnabled()

  const items = entries
    .map((entry) => ({ entry, invocable: !enforcementEnabled || isAgentInvocable(entry, acl) }))
    .filter(({ invocable }) => invocable || isManager)
    .map(({ entry, invocable }) => {
      const source = resolveAgentDefinitionSource(entry)
      return {
        id: entry.id,
        resultKind: entry.resultKind,
        agentType: entry.agentType ?? null,
        allowedActions: entry.allowedActions ? [...entry.allowedActions] : null,
        runtime: entry.runtime,
        externalRunner: entry.externalRunner ?? null,
        source,
        ...(source === 'ui' && entry.version !== undefined ? { version: entry.version } : {}),
        ...(entry.stale ? { stale: true } : {}),
        tools: entry.tools,
        skills: entry.skills,
        acceptedMediaTypes: entry.acceptedMediaTypes ? [...entry.acceptedMediaTypes] : [],
        ...(isManager ? { requiredFeatures: entry.requiredFeatures ? [...entry.requiredFeatures] : [] } : {}),
        ...(principalStates ? { principal: summarizeAgentPrincipal(entry, principalStates.get(entry.id)) } : {}),
        invocable,
        label: entry.label,
        description: entry.description,
        icon: iconByAgent.get(entry.id) ?? null,
        tags: tagsByAgent.get(entry.id) ?? [],
        // Never expose encrypted `sampleInput` on the list endpoint for UI-defined agents.
        ...(source === 'ui' ? {} : { sampleInput: entry.sampleInput }),
        outcomeSchema: resolveAgentOutcomeJsonSchema(entry),
        facts: entry.facts,
      }
    })
  return NextResponse.json({ items })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'List agents',
  methods: {
    GET: {
      summary: 'List registered agents',
      description:
        'Returns the in-module agent registry (id, result kind, declared agent type, narrowed action vocabulary, tools, skills, label, description, OUTCOME JSON-Schema) for agents declared via defineAgent or the file-agent conventions, merged with the tenant presentation overrides (icon, tags). Each item carries whether the caller may invoke it; callers holding agent_orchestrator.agents.manage also receive the declared requiredFeatures and the principal summary (declared, provisioned and enabled in the selected organization, tool ACL mode, required flag, declared role features; null when the agent has no principal) of each agent, while other callers only receive the agents they may invoke and never the feature names or principals. The ACL (and so the manager-only fields) is only loaded when some agent declares requiredFeatures or a principal.',
      responses: [
        { status: 200, description: 'Registered agents', schema: agentListResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.view', schema: errorSchema },
      ],
    },
  },
}
