import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { describeScorers } from '../../lib/eval/registry'
import { ensureAgentRubricsLoaded, listRubrics, type RubricDescriptor } from '../../lib/eval/rubrics'
import { agentOrchestratorTag } from '../openapi'

/**
 * Projection of the scorer registry that DRIVES the generated assertion form.
 *
 * The backend page used to import the registry module directly, which shipped
 * every scorer's zod schema, `score` body and PII regexes to the browser. Serving
 * the descriptors instead keeps the registry server-side and the client bundle
 * flat, and gives third parties a stable contract for the catalog.
 *
 * The payload is a projection of CODE, not of tenant data, so it is identical for
 * every caller and is cached for the process lifetime — a deploy replaces the
 * process, so there is no invalidation path to get wrong.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.eval.manage'] },
}

const errorSchema = z.object({ error: z.string() })

let cachedScorers: ReturnType<typeof describeScorers> | null = null

const querySchema = z.object({ agentDefinitionId: z.string().min(1).max(100).optional() })

const AGENT_SOURCE_FEATURE = 'agent_orchestrator.agents.view'

type FeatureChecker = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

async function canReadAgentSource(req: Request, auth: AuthContext | null | undefined): Promise<boolean> {
  if (!auth?.sub) return false
  const container = await createRequestContainer()
  const featureContext = await resolveFeatureCheckContext({
    container,
    auth,
    request: req,
    requiredFeatures: [AGENT_SOURCE_FEATURE],
  })
  if (Array.isArray(featureContext.allowedOrganizationIds) && featureContext.allowedOrganizationIds.length === 0) return false
  const rbac = container.resolve('rbacService') as FeatureChecker
  return rbac.userHasAllFeatures(auth.sub, [AGENT_SOURCE_FEATURE], {
    tenantId: featureContext.scope.tenantId ?? auth.tenantId ?? null,
    organizationId: featureContext.organizationId,
  })
}

function withoutAgentRubricText(entries: RubricDescriptor[]): RubricDescriptor[] {
  return entries.map((entry) =>
    entry.source === 'agent' ? { key: entry.key, title: entry.title, titleKey: entry.titleKey, source: entry.source } : entry,
  )
}

/**
 * `rubrics` lists the judge rubrics a `{ rubricRef }` config can name: the
 * agent's own (`source: 'agent'`) when `agentDefinitionId` is given, then the
 * built-ins it does not shadow, each with its full rubric. Defined in code or
 * agent files, so no tenant data is involved. An agent's own rubric text is
 * agent source, so it is returned only to callers who may also read that source
 * through the Files endpoint (`agents.view`, checked in the same organization
 * scope the dispatcher uses); others get the key and title.
 */
export async function GET(req: Request, ctx?: { auth?: AuthContext | null }) {
  if (!cachedScorers) cachedScorers = describeScorers()
  const url = new URL(req.url)
  const query = querySchema.safeParse({ agentDefinitionId: url.searchParams.get('agentDefinitionId') ?? undefined })
  const agentId = query.success ? query.data.agentDefinitionId ?? null : null
  if (!agentId) return NextResponse.json({ scorers: cachedScorers, rubrics: listRubrics(null) })
  await ensureAgentRubricsLoaded()
  const rubrics = listRubrics(agentId)
  const visible = rubrics.some((entry) => entry.source === 'agent') && !(await canReadAgentSource(req, ctx?.auth))
    ? withoutAgentRubricText(rubrics)
    : rubrics
  return NextResponse.json({ scorers: cachedScorers, rubrics: visible })
}

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'List available eval scorers',
  methods: {
    GET: {
      summary: 'Scorer registry descriptors used to render the evaluation-assertion form',
      description:
        'Optional query `agentDefinitionId` adds that agent\'s own judge rubrics to `rubrics`. ' +
        'Returns every registered scorer as { scorerKey, labelKey, group, kind, fields[] }. `fields[]` is UI ' +
        'metadata (kind, label key, bounds, options) from which the assertion form is generated, so a new ' +
        'scorer becomes configurable without a UI change. `kind` maps to the assertion `type` column: only ' +
        '`deterministic` scorers may back a `gate`-severity assertion. Deprecated aliases are included and ' +
        'flagged with `deprecated: true` plus `deprecatedInFavourOf`. `rubrics` is the judge rubric library as ' +
        '{ key, title, titleKey?, source: builtin|agent, rubric? }: the keys an llm_judge `{ rubricRef }` config may name ' +
        '(agent rubrics shadow built-ins of the same key). `rubric` is the full judge rubric (promptTemplate, ' +
        'evaluationSteps, scoring, sampling and threshold settings) so the library can be browsed; it is omitted from ' +
        '`source: agent` entries unless the caller also holds agent_orchestrator.agents.view. ' +
        'Gated by agent_orchestrator.eval.manage.',
      responses: [{ status: 200, description: 'Scorer descriptors and the judge rubric library' }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.eval.manage', schema: errorSchema },
      ],
    },
  },
}
