import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { ACTION_RISK_TIERS } from '../../../lib/disposition/autoApprovalPolicy'
import {
  readTenantAutoApprovalPolicy,
  tenantAutoApprovalPolicySchema,
} from '../../../lib/disposition/tenantAutoApprovalPolicy'
import {
  AUTO_APPROVAL_WRITE_FEATURES,
  UPDATE_AUTO_APPROVAL_POLICY_COMMAND_ID,
  hasAutoApprovalWriteAccess,
  type UpdateAutoApprovalPolicyCommandInput,
  type UpdateAutoApprovalPolicyCommandResult,
} from '../../../commands/autoApproval'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Read/write the tenant's standing decision about unattended action.
 *
 * Reading uses the module's view gate so the page is reachable wherever the
 * other agent pages are; `canWrite` tells the page whether to offer the form.
 * Writing needs `agents.manage` in every organization of the tenant: it decides
 * what may happen to the whole tenant's data without a person in the loop, so
 * an admin limited to some organizations gets 403. The handler and the command
 * both re-check it so the rule holds even if the metadata guard is relaxed. The
 * write goes through the undoable `agent_orchestrator.autoApprovalPolicy.update`
 * command, and `updatedAt` is the optimistic-lock version of the tenant's
 * config row.
 */

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
  PUT: { requireAuth: true, requireFeatures: [...AUTO_APPROVAL_WRITE_FEATURES] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const { policy, source, updatedAt } = await readTenantAutoApprovalPolicy(container, auth.tenantId ?? null)
  const canWrite = await hasAutoApprovalWriteAccess(container, auth, auth.tenantId ?? null)
  return NextResponse.json({ policy, source, riskTiers: ACTION_RISK_TIERS, updatedAt, canWrite })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) {
    return NextResponse.json(
      { error: 'A tenant scope is required to save the auto-approval policy' },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  const allowed = await hasAutoApprovalWriteAccess(container, auth, auth.tenantId)
  if (!allowed) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  // The whole object or nothing: the schema this writes is the same one the
  // reader parses, and it accepts no partial. A body that could omit
  // `maxAutoApproveRisk` would raise the ceiling by silence, which is exactly the
  // reading `resolveTenantAutoApprovalPolicy` refuses to make.
  const parsed = tenantAutoApprovalPolicySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid auto-approval policy', details: parsed.error.issues },
      { status: 400 },
    )
  }

  const commandBus = container.resolve('commandBus') as CommandBus
  const commandCtx: CommandRuntimeContext = {
    container,
    auth: { ...auth, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: organizationId ? [organizationId] : null,
    request: req,
  }

  try {
    const { result } = await commandBus.execute<
      UpdateAutoApprovalPolicyCommandInput,
      UpdateAutoApprovalPolicyCommandResult
    >(UPDATE_AUTO_APPROVAL_POLICY_COMMAND_ID, {
      input: { tenantId: auth.tenantId, policy: parsed.data },
      ctx: commandCtx,
    })
    return NextResponse.json({ ...result, riskTiers: ACTION_RISK_TIERS })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }
}

const policyResponseSchema = z.object({
  policy: z.object({
    enabled: z.boolean(),
    maxAutoApproveRisk: z.enum(ACTION_RISK_TIERS),
  }),
  source: z.enum(['tenant', 'default']),
  riskTiers: z.array(z.enum(ACTION_RISK_TIERS)),
  updatedAt: z.string().nullable(),
  canWrite: z.boolean().optional(),
})

const conflictSchema = z.object({
  error: z.string(),
  code: z.string(),
  currentUpdatedAt: z.string(),
  expectedUpdatedAt: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Agent auto-approval policy',
  methods: {
    GET: {
      summary: 'Read the tenant auto-approval policy',
      description:
        'Returns the policy the disposition service applies, whether it is the tenant’s own row or the inherited conservative default, and updatedAt — the optimistic-lock version to send back on save (null while the tenant has no row), and canWrite — whether the caller holds agent_orchestrator.agents.manage in every organization of the tenant. Gated by agent_orchestrator.agents.view.',
      responses: [{ status: 200, description: 'Resolved policy', schema: policyResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        {
          status: 403,
          description: 'Missing agent_orchestrator.agents.view',
          schema: z.object({ error: z.string() }),
        },
      ],
    },
    PUT: {
      summary: 'Save the tenant auto-approval policy',
      description:
        'Writes the tenant-scoped policy row (the master switch and the highest action risk that may run unattended) through the undoable agent_orchestrator.autoApprovalPolicy.update command. The complete object is required. Send the x-om-ext-optimistic-lock-expected-updated-at header with the updatedAt from GET to reject a stale save with 409. Requires agent_orchestrator.agents.manage in every organization of the tenant (or super admin).',
      responses: [{ status: 200, description: 'Saved policy', schema: policyResponseSchema }],
      errors: [
        {
          status: 400,
          description: 'Invalid policy or missing tenant',
          schema: z.object({ error: z.string() }),
        },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        {
          status: 403,
          description: 'Missing agent_orchestrator.agents.manage in some organization of the tenant',
          schema: z.object({ error: z.string() }),
        },
        { status: 409, description: 'The policy changed since it was read', schema: conflictSchema },
        { status: 503, description: 'Config store unavailable', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
