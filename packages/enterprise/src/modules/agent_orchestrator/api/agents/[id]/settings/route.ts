import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getAgentEntry, ensureAgentsLoaded } from '../../../../lib/sdk/defineAgent'
import { writeAgentSettingAtomically } from '../../../../lib/settings/agentSettings'
import { agentIconWriteSchema } from '../../../../data/validators'
import { AGENT_ICON_NAMES } from '../../../../data/agentIcons'

export const metadata = {
  PUT: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.manage'] },
}

const responseSchema = z.object({
  agentId: z.string(),
  icon: z.enum(AGENT_ICON_NAMES).nullable(),
  tags: z.array(z.string()),
  updatedAt: z.string(),
})

const errorSchema = z.object({ error: z.string() })

type RouteContext = { params: Promise<{ id: string }> }

export async function PUT(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) {
    return NextResponse.json({ error: 'Tenant scope required' }, { status: 400 })
  }
  const { id } = await ctx.params

  await ensureAgentsLoaded()
  if (!getAgentEntry(id)) return NextResponse.json({ error: 'Agent not found' }, { status: 404 })

  const parsed = agentIconWriteSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', fieldErrors: parsed.error.flatten().fieldErrors },
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) {
    return NextResponse.json({ error: 'Tenant scope required' }, { status: 400 })
  }
  const em = (container.resolve('em') as EntityManager).fork()
  try {
    const saved = await writeAgentSettingAtomically(em, {
      scope: { tenantId: auth.tenantId, organizationId },
      agentId: id,
      icon: parsed.data.icon,
      tags: parsed.data.tags,
      expectedUpdatedAt: parsed.data.updatedAt ?? null,
      request: req,
    })
    return NextResponse.json(saved)
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Update agent presentation settings',
  methods: {
    PUT: {
      summary: "Set an agent's presentation icon and tags",
      description:
        'Upserts the per-(tenant, organization) presentation icon and operator tags for an agent definition. Both fields are optional and an omitted one is left unchanged. Optimistic-locked on the settings row updatedAt, checked on the row locked for update; a concurrent first save answers 409. Gated by agent_orchestrator.agents.manage.',
      responses: [{ status: 200, description: 'Updated settings', schema: responseSchema }],
      errors: [
        { status: 400, description: 'Validation failed / missing scope', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.manage', schema: errorSchema },
        { status: 404, description: 'Unknown agent id', schema: errorSchema },
        { status: 409, description: 'Optimistic lock conflict', schema: errorSchema },
      ],
    },
  },
}
