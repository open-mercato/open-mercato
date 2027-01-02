import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, sql } from 'kysely'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  loadFeatureOrganizationHierarchyCandidates,
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScopeForRequest,
  type FeatureOrganizationHierarchyCandidate,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import {
  accumulateSupplementaryQuantities,
  annualReportSchema,
  buildAnnualReportCsv,
  type AnnualReport,
} from '../../../lib/annual-report'
import { getCountryRiskTier } from '../../../lib/reference-data'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['eudr.statements.view'] },
}

const logger = createLogger('eudr').child({ route: 'reports/annual' })
const INCLUDED_STATUSES = ['submitted', 'available', 'withdrawn', 'archived'] as const

const querySchema = z.object({
  year: z.coerce.number().int().min(2020).max(2100),
  format: z.enum(['json', 'csv']).default('json'),
})

type AnnualReportDatabase = {
  eudr_due_diligence_statements: {
    id: string
    tenant_id: string
    organization_id: string
    submitted_at: Date | null
    filed_risk: Record<string, unknown> | null
    status: string
    commodity: string
    quantity_kg: string | number | null
    supplementary_unit: string | null
    supplementary_quantity: string | number | null
    deleted_at: Date | null
  }
  eudr_evidence_submissions: {
    statement_id: string | null
    tenant_id: string
    organization_id: string
    origin_country: string | null
    deleted_at: Date | null
  }
  eudr_risk_assessments: {
    id: string
    statement_id: string
    tenant_id: string
    organization_id: string
    conclusion: string
    is_simplified: boolean
    assessed_at: Date
    created_at: Date
    deleted_at: Date | null
  }
  eudr_mitigation_actions: {
    risk_assessment_id: string
    tenant_id: string
    organization_id: string
    status: string
    deleted_at: Date | null
  }
}

type ReportScope = {
  tenantId: string
  organizationIds: string[] | null
}

type RequestContext = ReportScope & {
  db: Kysely<AnnualReportDatabase>
  resolveFeatureScope: (feature: string) => Promise<ReportScope | null>
}

type StatusCountRow = { status: string; count: unknown; legacy: unknown }
type CommodityAggregateRow = {
  commodity: string
  count: unknown
  quantity_kg: unknown
}
type SupplementaryAggregateRow = {
  commodity: string
  unit: string | null
  quantity: unknown
}
type CountryAggregateRow = { country: string | null; tier?: string | null; submission_count: unknown }
type RiskAggregateRow = {
  assessments: unknown
  negligible: unknown
  non_negligible: unknown
  simplified: unknown
}
type MitigationAggregateRow = { total: unknown; completed: unknown }

async function resolveRequestContext(request: Request): Promise<RequestContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  const { translate } = await resolveTranslations()

  if (!auth?.tenantId) {
    throw new CrudHttpError(401, {
      error: translate('eudr.errors.unauthorized', 'Unauthorized'),
    })
  }

  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
  }
  const organizationIds = Array.isArray(organizationScope.filterIds)
    ? organizationScope.filterIds
    : organizationScope.selectedId
      ? [organizationScope.selectedId]
      : null
  const singleOrganizationId = organizationIds?.length === 1 ? organizationIds[0] : null
  const tenantId = auth.tenantId
  const userId = auth.sub ?? null
  const em = container.resolve('em') as EntityManager

  let rbacService: RbacService | null
  try {
    rbacService = container.resolve('rbacService') as RbacService
  } catch {
    rbacService = null
  }

  let candidatesPromise: Promise<readonly FeatureOrganizationHierarchyCandidate[]> | null = null
  const loadOrganizations = () => {
    candidatesPromise ??= loadFeatureOrganizationHierarchyCandidates(em, tenantId, organizationIds)
    return candidatesPromise
  }

  return {
    db: em.getKysely<AnnualReportDatabase>(),
    tenantId,
    organizationIds,
    resolveFeatureScope: async (feature: string): Promise<ReportScope | null> => {
      if (!rbacService || !userId) return null
      try {
        if (singleOrganizationId) {
          const allowed = await rbacService.userHasAllFeatures(userId, [feature], {
            tenantId,
            organizationId: singleOrganizationId,
          })
          return allowed ? { tenantId, organizationIds } : null
        }
        if (typeof rbacService.resolveFeatureOrganizationAccess === 'function') {
          const featureOrganizationIds = await resolveFeatureScopedOrganizationIds({
            em,
            rbac: rbacService,
            subject: userId,
            tenantId,
            organizationIds,
            requiredFeatures: [feature],
            loadOrganizations,
          })
          if (featureOrganizationIds === null) {
            return { tenantId, organizationIds }
          }
          return featureOrganizationIds.length > 0
            ? { tenantId, organizationIds: featureOrganizationIds }
            : null
        }
        return null
      } catch (err) {
        logger.error('eudr.annual-report feature scope resolution failed', { err, feature })
        getTelemetryRuntime()?.reportError(err, { module: 'eudr', code: 'eudr.annual_report_feature_scope_failed' })
        return null
      }
    },
  }
}

function buildStatementBucket(
  db: Kysely<AnnualReportDatabase>,
  scope: ReportScope,
  start: Date,
  end: Date,
) {
  let query = db
    .selectFrom('eudr_due_diligence_statements')
    .where('tenant_id', '=', scope.tenantId)
    .where('deleted_at', 'is', null)
    .where('submitted_at', '>=', start)
    .where('submitted_at', '<', end)
    .where('status', 'in', [...INCLUDED_STATUSES])

  if (Array.isArray(scope.organizationIds)) {
    query = query.where('organization_id', 'in', scope.organizationIds)
  }
  return query
}

function buildLatestAssessments(
  db: Kysely<AnnualReportDatabase>,
  scope: ReportScope,
  start: Date,
  end: Date,
) {
  let query = db
    .selectFrom('eudr_risk_assessments')
    .distinctOn('statement_id')
    .select(['id', 'statement_id', 'conclusion', 'is_simplified'])
    .where('tenant_id', '=', scope.tenantId)
    .where('deleted_at', 'is', null)
    .where('statement_id', 'in', buildStatementBucket(db, scope, start, end).where('filed_risk', 'is', null).select('id'))
    .where('assessed_at', '<', end)
    .orderBy('statement_id', 'asc')
    .orderBy('assessed_at', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')

  if (Array.isArray(scope.organizationIds)) {
    query = query.where('organization_id', 'in', scope.organizationIds)
  }
  return query
}

function normalizeCount(value: unknown): number {
  const count = Number(value ?? 0)
  return Number.isFinite(count) && count >= 0 ? count : 0
}

function normalizeQuantity(value: unknown): string {
  const quantity = typeof value === 'bigint'
    ? value.toString()
    : (typeof value === 'string' || typeof value === 'number' ? value : null)
  return accumulateSupplementaryQuantities([{ unit: 'KG', quantity }])[0]?.quantity ?? '0.000'
}

async function fetchStatementAggregates(
  db: Kysely<AnnualReportDatabase>,
  scope: ReportScope,
  start: Date,
  end: Date,
): Promise<AnnualReport['statements'] & { legacyStatements: number }> {
  const [rawStatusRows, rawCommodityRows, rawSupplementaryRows] = await Promise.all([
    buildStatementBucket(db, scope, start, end)
      .select(['status', sql<string>`count(*)`.as('count'), sql<string>`count(*) filter (where filed_risk is null)`.as('legacy')])
      .groupBy('status')
      .orderBy('status', 'asc')
      .execute(),
    buildStatementBucket(db, scope, start, end)
      .select([
        'commodity',
        sql<string>`count(*)`.as('count'),
        sql<string>`coalesce(sum(quantity_kg), 0)`.as('quantity_kg'),
      ])
      .groupBy('commodity')
      .orderBy('commodity', 'asc')
      .execute(),
    buildStatementBucket(db, scope, start, end)
      .select([
        'commodity',
        'supplementary_unit as unit',
        sql<string>`coalesce(sum(supplementary_quantity), 0)`.as('quantity'),
      ])
      .where('supplementary_unit', 'is not', null)
      .where(sql<boolean>`trim(supplementary_unit) != ''`)
      .groupBy(['commodity', 'supplementary_unit'])
      .orderBy('commodity', 'asc')
      .orderBy('supplementary_unit', 'asc')
      .execute(),
  ])

  const statusRows = rawStatusRows as StatusCountRow[]
  const commodityRows = rawCommodityRows as CommodityAggregateRow[]
  const supplementaryRows = rawSupplementaryRows as SupplementaryAggregateRow[]
  const byStatus = Object.fromEntries(
    statusRows.map((row) => [row.status, normalizeCount(row.count)]),
  )
  const supplementaryByCommodity = new Map<string, SupplementaryAggregateRow[]>()
  for (const row of supplementaryRows) {
    const rows = supplementaryByCommodity.get(row.commodity) ?? []
    rows.push(row)
    supplementaryByCommodity.set(row.commodity, rows)
  }

  return {
    legacyStatements: statusRows.reduce((total, row) => total + normalizeCount(row.legacy), 0),
    total: Object.values(byStatus).reduce((total, count) => total + count, 0),
    byStatus,
    byCommodity: commodityRows.map((row) => ({
      commodity: row.commodity,
      count: normalizeCount(row.count),
      quantityKg: normalizeQuantity(row.quantity_kg),
      supplementaryQuantities: accumulateSupplementaryQuantities(
        (supplementaryByCommodity.get(row.commodity) ?? []).map((supplementary) => ({
          unit: supplementary.unit,
          quantity: typeof supplementary.quantity === 'bigint'
            ? supplementary.quantity.toString()
            : (typeof supplementary.quantity === 'string' || typeof supplementary.quantity === 'number'
                ? supplementary.quantity
                : null),
        })),
      ),
    })),
  }
}

async function fetchCountryAggregates(
  db: Kysely<AnnualReportDatabase>,
  scope: ReportScope,
  start: Date,
  end: Date,
): Promise<NonNullable<AnnualReport['countries']>> {
  let query = db
    .selectFrom('eudr_evidence_submissions')
    .select([
      'origin_country as country',
      sql<string>`count(*)`.as('submission_count'),
    ])
    .where('tenant_id', '=', scope.tenantId)
    .where('deleted_at', 'is', null)
    .where('origin_country', 'is not', null)
    .where(sql<boolean>`trim(origin_country) != ''`)
    .where('statement_id', 'in', buildStatementBucket(db, scope, start, end).where('filed_risk', 'is', null).select('id'))
    .groupBy('origin_country')
    .orderBy('origin_country', 'asc')

  if (Array.isArray(scope.organizationIds)) {
    query = query.where('organization_id', 'in', scope.organizationIds)
  }

  const origins = buildStatementBucket(db, scope, start, end)
    .where('filed_risk', 'is not', null)
    .select([
      sql<string>`jsonb_array_elements_text(filed_risk -> 'originCountries')`.as('country'),
      sql<unknown>`filed_risk -> 'countryRisks'`.as('tiers'),
    ])
  const [legacy, filed] = await Promise.all([
    query.execute(),
    db.selectFrom(origins.as('origins'))
      .select([
        'country',
        sql<string>`(select r ->> 'tier' from jsonb_array_elements(tiers) r where r ->> 'country' = origins.country limit 1)`.as('tier'),
        sql<string>`count(*)`.as('submission_count'),
      ])
      .groupBy(['country', 'tiers'])
      .execute(),
  ])
  const rows: CountryAggregateRow[] = [...legacy, ...filed]
  const grouped = new Map<string, NonNullable<AnnualReport['countries']>[number]>()
  for (const row of rows) {
    const country = row.country?.trim().toUpperCase()
    if (!country) continue
    const tier = row.tier ?? getCountryRiskTier(country)
    const key = country + '/' + tier
    const submissionCount = (grouped.get(key)?.submissionCount ?? 0) + normalizeCount(row.submission_count)
    grouped.set(key, { country, tier, submissionCount })
  }
  return [...grouped.values()].sort((a, b) => a.country.localeCompare(b.country) || a.tier.localeCompare(b.tier))
}

async function fetchRiskAggregates(
  db: Kysely<AnnualReportDatabase>,
  scope: ReportScope,
  start: Date,
  end: Date,
): Promise<{
  risk: NonNullable<AnnualReport['risk']>
  mitigation: NonNullable<AnnualReport['mitigation']>
}> {
  const latestAssessments = buildLatestAssessments(db, scope, start, end)
  const latestAssessmentIds = db
    .selectFrom(latestAssessments.as('latest_assessment'))
    .select('latest_assessment.id')

  let mitigationQuery = db
    .selectFrom('eudr_mitigation_actions')
    .select([
      sql<string>`count(*)`.as('total'),
      sql<string>`count(*) filter (where status = 'completed')`.as('completed'),
    ])
    .where('tenant_id', '=', scope.tenantId)
    .where('deleted_at', 'is', null)
    .where('risk_assessment_id', 'in', latestAssessmentIds)

  if (Array.isArray(scope.organizationIds)) {
    mitigationQuery = mitigationQuery.where('organization_id', 'in', scope.organizationIds)
  }

  const [rawRisk, rawMitigation, filed] = await Promise.all([
    db
      .selectFrom(latestAssessments.as('latest_assessment'))
      .select([
        sql<string>`count(*)`.as('assessments'),
        sql<string>`count(*) filter (where conclusion = 'negligible')`.as('negligible'),
        sql<string>`count(*) filter (where conclusion = 'non_negligible')`.as('non_negligible'),
        sql<string>`count(*) filter (where is_simplified = true)`.as('simplified'),
      ])
      .executeTakeFirst(),
    mitigationQuery.executeTakeFirst(),
    buildStatementBucket(db, scope, start, end)
      .where('filed_risk', 'is not', null)
      .select([
        sql<string>`count(filed_risk ->> 'conclusion')`.as('assessments'),
        sql<string>`count(*) filter (where filed_risk ->> 'conclusion' = 'negligible')`.as('negligible'),
        sql<string>`count(*) filter (where filed_risk ->> 'conclusion' = 'non_negligible')`.as('non_negligible'),
        sql<string>`count(*) filter (where filed_risk ->> 'isSimplified' = 'true')`.as('simplified'),
        sql<string>`sum(jsonb_array_length(filed_risk -> 'mitigationActions'))`.as('total'),
        sql<string>`sum((select count(*) from jsonb_array_elements(filed_risk -> 'mitigationActions') m
          where m ->> 'status' = 'completed'))`.as('completed'),
      ])
      .executeTakeFirst(),
  ])
  const riskRow = (rawRisk ?? {}) as Partial<RiskAggregateRow>
  const mitigationRow = (rawMitigation ?? {}) as Partial<MitigationAggregateRow>

  return {
    risk: {
      assessments: normalizeCount(riskRow.assessments) + normalizeCount(filed?.assessments),
      negligible: normalizeCount(riskRow.negligible) + normalizeCount(filed?.negligible),
      nonNegligible: normalizeCount(riskRow.non_negligible) + normalizeCount(filed?.non_negligible),
      simplified: normalizeCount(riskRow.simplified) + normalizeCount(filed?.simplified),
    },
    mitigation: {
      total: normalizeCount(mitigationRow.total) + normalizeCount(filed?.total),
      completed: normalizeCount(mitigationRow.completed) + normalizeCount(filed?.completed),
    },
  }
}

export async function GET(request: Request) {
  const parsedQuery = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()))
  if (!parsedQuery.success) {
    const { translate } = await resolveTranslations()
    return Response.json({
      error: translate('eudr.errors.invalid_query', 'Invalid query'),
      details: parsedQuery.error.flatten(),
    }, { status: 400 })
  }

  try {
    const context = await resolveRequestContext(request)
    const scope: ReportScope = {
      tenantId: context.tenantId,
      organizationIds: context.organizationIds,
    }
    const start = new Date(Date.UTC(parsedQuery.data.year, 0, 1))
    const end = new Date(Date.UTC(parsedQuery.data.year + 1, 0, 1))
    const [countriesScope, riskScope] = await Promise.all([
      context.resolveFeatureScope('eudr.submissions.view'),
      context.resolveFeatureScope('eudr.risk.view'),
    ])
    const canViewCountries = countriesScope !== null
    const canViewRisk = riskScope !== null

    const [{ legacyStatements, ...statements }, countries, riskBlocks] = await Promise.all([
      fetchStatementAggregates(context.db, scope, start, end),
      countriesScope
        ? fetchCountryAggregates(context.db, countriesScope, start, end)
        : Promise.resolve(null),
      riskScope
        ? fetchRiskAggregates(context.db, riskScope, start, end)
        : Promise.resolve(null),
    ])

    const report = annualReportSchema.parse({
      year: parsedQuery.data.year,
      generatedAt: new Date().toISOString(),
      disclosure: {
        kind: 'summary',
        omittedBlocks: [...(canViewCountries ? [] : ['countries']), ...(canViewRisk ? [] : ['risk', 'mitigation'])],
        narrativeRequiredWhereApplicable: ['dueDiligenceSystem', 'riskAssessmentEvidence', 'mitigationMeasures', 'consultation'],
        legacyStatements,
      },
      statements,
      ...(countries !== null ? { countries } : {}),
      ...(riskBlocks !== null ? riskBlocks : {}),
    })

    if (parsedQuery.data.format === 'csv') {
      const serialized = buildAnnualReportCsv(report)
      return new Response(serialized.content, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'X-EUDR-Report-Scope': 'commodity-summary',
          'Content-Disposition': `attachment; filename="eudr-annual-report-${report.year}.csv"`,
        },
      })
    }

    return Response.json(report)
  } catch (error) {
    if (isCrudHttpError(error)) {
      return Response.json(error.body, { status: error.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('Annual report generation failed', { err: error })
    return Response.json(
      { error: translate('eudr.errors.annual_report_failed', 'Failed to generate EUDR annual report') },
      { status: 500 },
    )
  }
}

const errorSchema = z.object({
  error: z.string(),
  details: z.unknown().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'EUDR',
  summary: 'Generate an annual EUDR due diligence report',
  methods: {
    GET: {
      summary: 'Generate an annual EUDR due diligence report',
      description: 'Returns aggregate-only annual statement metrics. Country, risk, and mitigation blocks are omitted unless the caller holds their corresponding view features. The disclosure lists exclusions and applicable narrative still required. CSV contains commodity totals only. Count and mass appear on the first row per commodity, with blank cells for additional units.',
      query: querySchema,
      responses: [
        {
          status: 200,
          description: 'Annual EUDR due diligence report (JSON by default; with format=csv the same endpoint streams a statement-derived commodity table as text/csv)',
          schema: annualReportSchema,
        },
        { status: 400, description: 'Invalid report query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 500, description: 'Annual report generation failed', schema: errorSchema },
      ],
    },
  },
}
