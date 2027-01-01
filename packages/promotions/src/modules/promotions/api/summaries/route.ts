import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { Code, Promotion, Rule } from '../../data/entities'
import {
  buildCrudErrorResponse,
  isOrganizationAllowedByScope,
  resolveAuthorizedMultiOrgReadScope,
} from '../../lib/authorizedOrgScope'
import {
  promotionSummariesResponseSchema,
  promotionSummaryQuerySchema,
  promotionSummaryQueryWireSchema,
  type PromotionSummary,
} from '../../data/validators'

const VIEW_FEATURES = ['promotions.view']
const CODE_FEATURES = ['promotions.codes.manage']

export const metadata = {
  GET: { requireAuth: true, requireFeatures: VIEW_FEATURES },
}

type ScopedRow = { organization_id: string; tenant_id: string }
type PromotionChild = ScopedRow & { promotion_id: string }
type SummaryDatabase = {
  promotion_rules: PromotionChild
  promotion_benefits: PromotionChild
  promotion_usages: PromotionChild & { reverted_at: Date | null }
  promotion_code_usages: ScopedRow & { code_id: string; reverted_at: Date | null }
}

const codeIdSchema = z.string().uuid()
const responseOptions = { headers: { 'Cache-Control': 'private, no-store' } }

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId || !auth.sub) {
    return NextResponse.json({ error: translate('promotions.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const parsed = promotionSummaryQuerySchema.safeParse({ ids: new URL(req.url).searchParams.get('ids') })
  if (!parsed.success) {
    return NextResponse.json({ error: translate('promotions.errors.invalidInput', 'Invalid input') }, { status: 400 })
  }

  const { sub } = auth
  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  let readScope
  try {
    readScope = resolveAuthorizedMultiOrgReadScope({ scope, auth, request: req, translate })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err, translate, responseOptions.headers)
    }
    throw err
  }
  const { tenantId, organizationIds: candidates, isEmpty } = readScope
  if (isEmpty) return NextResponse.json({ items: [] }, responseOptions)

  const em = container.resolve<EntityManager>('em').fork()
  const rbac = container.resolve<RbacService>('rbacService')
  const viewOrgIds = await resolveFeatureScopedOrganizationIds({
    em, rbac, subject: sub, tenantId, organizationIds: candidates, requiredFeatures: VIEW_FEATURES,
  })
  const allowedOrgIds = viewOrgIds === null
    ? candidates
    : candidates === null
      ? viewOrgIds
      : viewOrgIds.filter((id) => candidates.includes(id))
  if (allowedOrgIds?.length === 0) return NextResponse.json({ items: [] }, responseOptions)

  const promotions = (await findWithDecryption(em, Promotion, {
    id: { $in: [...new Set(parsed.data.ids)] },
    tenantId,
    deletedAt: null,
    ...(allowedOrgIds ? { organizationId: { $in: allowedOrgIds } } : {}),
  }, { fields: ['id', 'organizationId', 'tenantId'] }, { tenantId })).filter(
    (promo) => isOrganizationAllowedByScope(scope, promo.organizationId),
  )
  if (!promotions.length) return NextResponse.json({ items: [] }, responseOptions)

  const promotionIds = promotions.map(({ id }) => id)
  const promotionOrgIds = [...new Set(promotions.map(({ organizationId }) => organizationId))]
  const db = em.getKysely<SummaryDatabase>()
  const countRows = (table: 'promotion_rules' | 'promotion_benefits' | 'promotion_usages') => db.selectFrom(table)
    .select(['promotion_id', 'organization_id'])
    .select(({ fn }) => fn.countAll<string>().as('total'))
    .where('promotion_id', 'in', promotionIds)
    .where('organization_id', 'in', promotionOrgIds)
    .where('tenant_id', '=', tenantId)
    .groupBy(['promotion_id', 'organization_id'])

  const [ruleCounts, benefitCounts, usageCounts, codeRules, codeOrgIds] = await Promise.all([
    countRows('promotion_rules').execute(),
    countRows('promotion_benefits').execute(),
    countRows('promotion_usages').where('reverted_at', 'is', null).execute(),
    findWithDecryption(em, Rule, {
      promotionId: { $in: promotionIds },
      organizationId: { $in: promotionOrgIds },
      tenantId,
      ruleType: 'code',
    }, { fields: ['promotionId', 'organizationId', 'tenantId', 'config'] }, { tenantId }),
    resolveFeatureScopedOrganizationIds({
      em, rbac, subject: sub, tenantId, organizationIds: promotionOrgIds, requiredFeatures: CODE_FEATURES,
    }),
  ])

  const orgByPromotion = new Map(promotions.map(({ id, organizationId }) => [id, organizationId]))
  const countsByPromotion = (rows: typeof ruleCounts) => new Map(rows
    .filter(({ promotion_id, organization_id }) => orgByPromotion.get(promotion_id) === organization_id)
    .map(({ promotion_id, total }) => [promotion_id, Number(total)]))
  const rules = countsByPromotion(ruleCounts)
  const benefits = countsByPromotion(benefitCounts)
  const usages = countsByPromotion(usageCounts)

  const idsByPromotion = new Map<string, Set<string>>()
  const codeIds = new Set<string>()
  for (const rule of codeRules) {
    if (orgByPromotion.get(rule.promotionId) !== rule.organizationId) continue
    const codeId = codeIdSchema.safeParse(rule.config?.codeId)
    if (!codeId.success) continue
    const ids = idsByPromotion.get(rule.promotionId) ?? new Set<string>()
    const id = codeId.data.toLowerCase()
    ids.add(id)
    idsByPromotion.set(rule.promotionId, ids)
    codeIds.add(id)
  }

  const codes = codeIds.size ? await findWithDecryption(em, Code, {
    id: { $in: [...codeIds] },
    organizationId: { $in: promotionOrgIds },
    tenantId,
    deletedAt: null,
  }, { fields: ['id', 'name', 'organizationId', 'tenantId'] }, { tenantId }) : []
  const codeById = new Map(codes.map((code) => [code.id, code]))
  const codeReadOrgs = codeOrgIds === null ? null : new Set(codeOrgIds)
  const readableCodeIds = codes.filter(({ organizationId }) => codeReadOrgs?.has(organizationId) ?? true).map(({ id }) => id)
  const codeUsageCounts = readableCodeIds.length ? await db.selectFrom('promotion_code_usages')
    .select(['code_id', 'organization_id'])
    .select(({ fn }) => fn.countAll<string>().as('total'))
    .where('code_id', 'in', readableCodeIds)
    .where('organization_id', 'in', codeOrgIds ?? promotionOrgIds)
    .where('tenant_id', '=', tenantId)
    .where('reverted_at', 'is', null)
    .groupBy(['code_id', 'organization_id'])
    .execute() : []
  const usesByCode = new Map(codeUsageCounts
    .filter(({ code_id, organization_id }) => codeById.get(code_id)?.organizationId === organization_id)
    .map(({ code_id, total }) => [code_id, Number(total)]))

  const items = promotions.map(({ id, organizationId }): PromotionSummary => {
    const linkedCodes = [...(idsByPromotion.get(id) ?? [])]
      .map((codeId) => codeById.get(codeId))
      .filter((code): code is Code => code?.organizationId === organizationId)
    return {
      id,
      useCount: usages.get(id) ?? 0,
      ruleCount: rules.get(id) ?? 0,
      benefitCount: benefits.get(id) ?? 0,
      codeCount: linkedCodes.length,
      ...(codeReadOrgs === null || codeReadOrgs.has(organizationId) ? {
        codes: linkedCodes
          .map(({ id: codeId, name }) => ({ id: codeId, name, useCount: usesByCode.get(codeId) ?? 0 }))
          .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)),
      } : {}),
    }
  })
  return NextResponse.json({ items }, responseOptions)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Promotions',
  summary: 'Read promotion and code usage summaries',
  methods: {
    GET: {
      query: promotionSummaryQueryWireSchema,
      responses: [
        { status: 200, description: 'Summaries for visible promotions', schema: promotionSummariesResponseSchema },
        { status: 400, description: 'Invalid promotion IDs' },
      ],
    },
  },
}
