import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { canViewTenantAuditLogs } from '@open-mercato/core/modules/audit_logs/api/audit-logs/readScope'
import { resolveActionAgentAttribution } from '../../../../lib/identity/actionAgentAttribution'
import { displayNameOf, loadUserDisplayNames, resolveUserDisplayNameAccess } from '../../../../lib/identity/userDisplayNames'
import {
  RUN_CORRELATION_KEY,
  parseCorrelationKeys,
  readCorrelationValue,
} from '../../../../lib/identity/runActionCorrelation'

/**
 * Audit chain by instigator (Agent Identity & On-Behalf-Of, Wave 4 P2).
 *
 * Returns every action a given human caused **directly** (`actor_user_id = human`)
 * AND **via agents** (`on_behalf_of_user_id = human`, where the actor is the
 * agent principal). Both arms are read from the SAME `action_logs` table written
 * through the audited Command path — there is no parallel audit store. Org-scoped:
 * every row is filtered by the caller's `organization_id`, so org B can never read
 * org A's chain. RBAC-gated by `agent_orchestrator.identity.read`; reading another
 * user's chain additionally requires `audit_logs.view_tenant` in every organization the
 * read covers (the same rule the audit_logs module applies to other actors' rows).
 *
 * The filter runs through Kysely, but `command_id` / `action_label` are encrypted
 * columns, so their values are re-read via `findWithDecryption` before responding.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.identity.read'] },
}

const humanUserIdSchema = z.string().uuid()
const querySchema = z.object({
  limit: z.coerce.number().int().positive().max(200).default(100),
})

type RouteContext = { params: Promise<{ humanUserId: string }> }

const errorSchema = z.object({ error: z.string() })

const entrySchema = z.object({
  id: z.string(),
  commandId: z.string().nullable(),
  actionType: z.string().nullable(),
  actionLabel: z.string().nullable(),
  sourceKey: z.string().nullable(),
  resourceKind: z.string().nullable(),
  resourceId: z.string().nullable(),
  actorUserId: z.string().nullable(),
  /** Display name of `actorUserId` (user name, else email, else API-key label); null when unresolvable. */
  actorUserName: z.string().nullable(),
  onBehalfOfUserId: z.string().nullable(),
  /** Display name of `onBehalfOfUserId`; null when unresolvable. */
  onBehalfOfUserName: z.string().nullable(),
  createdAt: z.string().nullable(),
  /** `'direct'` when the human is the actor; `'via_agent'` when an agent acted on their behalf. */
  via: z.enum(['direct', 'via_agent']),
  agentRunId: z.string().nullable(),
  proposalId: z.string().nullable(),
  /** The agent behind the entry: stamped on it, else its run, else a proposal of the same workflow instance; null when unverifiable. */
  agentId: z.string().nullable(),
  agentVersion: z.string().nullable(),
})

const VIEW_TENANT_FEATURE = 'audit_logs.view_tenant'

type ResolvedAuth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>

async function canReadOtherUsersTrail(
  rbac: Pick<RbacService, 'userHasAllFeatures' | 'resolveFeatureOrganizationAccess'>,
  auth: ResolvedAuth,
  scopedOrganizationIds: string[] | null | undefined,
): Promise<boolean> {
  if (!Array.isArray(scopedOrganizationIds)) {
    return canViewTenantAuditLogs({ rbac, auth, organizationId: null })
  }
  for (const organizationId of scopedOrganizationIds) {
    const granted = await rbac.userHasAllFeatures(auth.sub, [VIEW_TENANT_FEATURE], {
      tenantId: auth.tenantId ?? null,
      organizationId,
    })
    if (!granted) return false
  }
  return true
}

async function resolveScopedDisplayNameAccess(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  auth: ResolvedAuth,
  scopedOrganizationIds: string[] | null | undefined,
  organizationId: string | null,
) {
  if (Array.isArray(scopedOrganizationIds) && scopedOrganizationIds.length > 1) {
    const grants = await Promise.all(
      scopedOrganizationIds.map((orgId) =>
        resolveUserDisplayNameAccess(container, auth, {
          tenantId: auth.tenantId!,
          organizationId: orgId,
        }),
      ),
    )
    return {
      includeUsers: grants.every((grant) => grant.includeUsers),
      includeApiKeys: grants.every((grant) => grant.includeApiKeys),
    }
  }
  return resolveUserDisplayNameAccess(container, auth, {
    tenantId: auth.tenantId!,
    organizationId,
  })
}

export const responseSchema = z.object({
  humanUserId: z.string(),
  /** Display name of `humanUserId` (user name, else email, else API-key label); null when unresolvable. */
  humanUserName: z.string().nullable(),
  items: z.array(entrySchema),
  total: z.number(),
})

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { humanUserId } = await ctx.params
  const parsedId = humanUserIdSchema.safeParse(humanUserId)
  if (!parsedId.success) return NextResponse.json({ error: 'Invalid user id' }, { status: 404 })

  const url = new URL(req.url)
  const parsedQuery = querySchema.safeParse({ limit: url.searchParams.get('limit') ?? undefined })
  if (!parsedQuery.success) return NextResponse.json({ error: 'Invalid query' }, { status: 400 })

  const container = await createRequestContainer()
  const { scope } = await resolveFeatureCheckContext({ container, auth, request: req })
  const scopedOrganizationIds = scope.selectedId ? [scope.selectedId] : scope.filterIds
  const organizationId = scopedOrganizationIds?.length === 1 ? scopedOrganizationIds[0] : null
  if (Array.isArray(scopedOrganizationIds) && scopedOrganizationIds.length === 0) {
    return NextResponse.json({ humanUserId: parsedId.data, humanUserName: null, items: [], total: 0 })
  }
  if (parsedId.data !== auth.sub) {
    const rbac = container.resolve('rbacService') as RbacService
    if (!(await canReadOtherUsersTrail(rbac, auth, scopedOrganizationIds))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
  }
  const em = (container.resolve('em') as EntityManager).fork()

  let query = (em.getKysely<Record<string, never>>() as any)
    .selectFrom('action_logs')
    .select([
      'action_logs.id as id',
      'action_logs.command_id as commandId',
      'action_logs.action_type as actionType',
      'action_logs.action_label as actionLabel',
      'action_logs.source_key as sourceKey',
      'action_logs.resource_kind as resourceKind',
      'action_logs.resource_id as resourceId',
      'action_logs.actor_user_id as actorUserId',
      'action_logs.on_behalf_of_user_id as onBehalfOfUserId',
      'action_logs.created_at as createdAt',
      'action_logs.correlation_keys as correlationKeys',
    ])
    .where('action_logs.deleted_at', 'is', null)
    .where('action_logs.tenant_id', '=', auth.tenantId)
    .where((eb: any) =>
      eb.or([
        eb('action_logs.actor_user_id', '=', parsedId.data),
        eb('action_logs.on_behalf_of_user_id', '=', parsedId.data),
      ]),
    )

  if (Array.isArray(scopedOrganizationIds)) {
    query = query.where('action_logs.organization_id', 'in', scopedOrganizationIds)
  }

  const rows = await query
    .orderBy('action_logs.created_at', 'desc')
    .orderBy('action_logs.id', 'desc')
    .limit(parsedQuery.data.limit)
    .execute()

  const typedRows = rows as Array<Record<string, unknown>>
  const decryptedById = new Map<string, ActionLog>()
  const ids = typedRows.map((row) => String(row.id))
  if (ids.length > 0) {
    const entries = await findWithDecryption(
      em,
      ActionLog,
      { id: { $in: ids }, tenantId: auth.tenantId },
      undefined,
      { tenantId: auth.tenantId, organizationId },
    )
    for (const entry of entries) decryptedById.set(entry.id, entry)
  }

  const readKeys = (row: Record<string, unknown>): string[] | null =>
    Array.isArray(row.correlationKeys) ? (row.correlationKeys as string[]) : null
  const attributions = await resolveActionAgentAttribution(
    em,
    { tenantId: auth.tenantId, organizationId, organizationIds: scopedOrganizationIds ?? undefined },
    typedRows.map((row) => parseCorrelationKeys(readKeys(row))),
  )
  const displayNameAccess = await resolveScopedDisplayNameAccess(
    container,
    auth,
    scopedOrganizationIds,
    organizationId,
  )
  const userNames =
    displayNameAccess.includeUsers || displayNameAccess.includeApiKeys
      ? await loadUserDisplayNames(
          em,
          { tenantId: auth.tenantId, organizationId },
          [
            parsedId.data,
            ...typedRows.flatMap((row) => [
              (row.actorUserId as string | null) ?? null,
              (row.onBehalfOfUserId as string | null) ?? null,
            ]),
          ],
          displayNameAccess,
        )
      : {}

  const items = typedRows.map((row, index) => {
    const decrypted = decryptedById.get(String(row.id))
    const actorUserId = (row.actorUserId as string | null) ?? null
    const onBehalfOf = (row.onBehalfOfUserId as string | null) ?? null
    const createdAt = row.createdAt
    const correlationKeys = readKeys(row)
    const agentRunId = readCorrelationValue(correlationKeys, RUN_CORRELATION_KEY)
    return {
      id: String(row.id),
      commandId: decrypted ? decrypted.commandId : (row.commandId as string | null) ?? null,
      actionType: (row.actionType as string | null) ?? null,
      actionLabel: decrypted ? decrypted.actionLabel ?? null : (row.actionLabel as string | null) ?? null,
      sourceKey: (row.sourceKey as string | null) ?? null,
      resourceKind: (row.resourceKind as string | null) ?? null,
      resourceId: (row.resourceId as string | null) ?? null,
      actorUserId,
      actorUserName: displayNameOf(userNames, actorUserId),
      onBehalfOfUserId: onBehalfOf,
      onBehalfOfUserName: displayNameOf(userNames, onBehalfOf),
      createdAt:
        createdAt instanceof Date
          ? createdAt.toISOString()
          : createdAt != null
            ? String(createdAt)
            : null,
      via: onBehalfOf === parsedId.data ? ('via_agent' as const) : ('direct' as const),
      agentRunId,
      proposalId: attributions[index]?.verifiedProposalId ?? null,
      agentId: attributions[index]?.agentId ?? null,
      agentVersion: attributions[index]?.agentVersion ?? null,
    }
  })

  return NextResponse.json({
    humanUserId: parsedId.data,
    humanUserName: displayNameOf(userNames, parsedId.data),
    items,
    total: items.length,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Audit chain by instigator',
  methods: {
    GET: {
      summary: 'List actions a human caused directly and via agents',
      description:
        'Returns ActionLog entries where the human is either the direct actor or the on-behalf-of principal of an agent action, joined on action_logs.on_behalf_of_user_id. `humanUserName` / `actorUserName` / `onBehalfOfUserName` carry the server-resolved display names of `humanUserId` / `actorUserId` / `onBehalfOfUserId` (null when unresolvable). `agentRunId` carries the run correlation recorded on the entry, or null. `proposalId` carries the proposal correlation only when a server record verifies it (the proposal belongs to the run or to the workflow instance named on the entry); an unverified id is returned as null. `agentId` / `agentVersion` name the agent and version behind the entry: stamped on it, else read from its run, else from a proposal that belongs to the same workflow instance as the entry; null when none can be verified. `via` keeps its on-behalf-of meaning. Org-scoped; gated by agent_orchestrator.identity.read. Reading another user\'s chain additionally requires audit_logs.view_tenant in every organization the read covers.',
      responses: [{ status: 200, description: 'Instigator audit chain', schema: responseSchema }],
      errors: [
        { status: 400, description: 'Invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.identity.read, or audit_logs.view_tenant for another user\'s chain', schema: errorSchema },
        { status: 404, description: 'Invalid user id', schema: errorSchema },
      ],
    },
  },
}
