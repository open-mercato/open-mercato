import { NextResponse } from 'next/server'
import { z } from 'zod'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  loadPersonCompanyLinks,
  summarizePersonCompanies,
} from '@open-mercato/core/modules/customers/lib/personCompanies'
import { completeLeadAffiliationBatch, serializePersonCompany } from '@open-mercato/core/modules/customers/lib/leadAffiliationBatch'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveAuthActorId } from '@open-mercato/core/modules/customers/lib/interactionRequestContext'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CustomerEntity,
  CustomerPersonCompanyLink,
} from '@open-mercato/core/modules/customers/data/entities'
import {
  personCompanyLinkCreateSchema,
  type PersonCompanyLinkCreateInput,
} from '@open-mercato/core/modules/customers/data/validators'
import { loadPersonContext } from './context'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const createSchema = z.object({
  companyId: z.string().uuid(),
  isPrimary: z.boolean().optional(),
})

const listResponseSchema = z.object({
  items: z.array(
    z.object({
      id: z.string().uuid(),
      companyId: z.string().uuid(),
      displayName: z.string(),
      isPrimary: z.boolean(),
    }),
  ),
})

const createResponseSchema = z.object({
  ok: z.literal(true),
  result: z.object({
    id: z.string().uuid(),
    companyId: z.string().uuid(),
    displayName: z.string(),
    isPrimary: z.boolean(),
  }),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.people.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.people.manage'] },
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  methods: {
    GET: {
      summary: 'List linked companies for a person',
      responses: [{ status: 200, description: 'Linked company rows', schema: listResponseSchema }],
      errors: [
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
      ],
    },
    POST: {
      summary: 'Link a company to a person',
      requestBody: { schema: createSchema },
      responses: [{ status: 200, description: 'Linked company row', schema: createResponseSchema }],
    },
  },
}

export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const { translate } = await resolveTranslations()
  try {
    const { id } = paramsSchema.parse({ id: ctx.params?.id })
    const { auth, container, em, person, profile, selectedOrganizationId } = await loadPersonContext(req, id)
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    if (!(await recordAccess.canRead(E.customers.customer_entity, person.id))) {
      throw notFound(translate('customers.errors.person_not_found', 'Person not found'))
    }
    const rbac = container.resolve<RbacService>('rbacService')
    const canViewCompanies = await rbac.userHasAllFeatures(
      auth.sub,
      ['customers.companies.view'],
      { tenantId: person.tenantId, organizationId: person.organizationId },
    )
    if (!canViewCompanies) {
      throw new CrudHttpError(403, { error: translate('customers.errors.access_denied', 'Access denied') })
    }
    const batchItems = await completeLeadAffiliationBatch(req, em, person, profile, selectedOrganizationId, recordAccess)
    if (batchItems) return NextResponse.json({ items: batchItems })
    const links = await loadPersonCompanyLinks(em, person)
    const readableCompanies = await recordAccess.filterRows(
      E.customers.customer_entity,
      summarizePersonCompanies(profile, links),
      (entry) => entry.companyId,
    )
    const items = readableCompanies.map(serializePersonCompany)
    return NextResponse.json({ items })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('customers.errors.validationFailed', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    return NextResponse.json({ error: translate('customers.errors.internal', 'Internal server error') }, { status: 500 })
  }
}

export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const { translate } = await resolveTranslations()
  try {
    const { id } = paramsSchema.parse({ id: ctx.params?.id })
    let payload = createSchema.parse(await readJsonSafe(req, {}))
    const { container, auth, selectedOrganizationId, em, person } = await loadPersonContext(req, id)
    if (!selectedOrganizationId) {
      throw new CrudHttpError(400, { error: translate('customers.errors.organization_required', 'Organization context is required') })
    }
    const guardUserId = resolveAuthActorId(auth)
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        tenantId: auth.tenantId,
        organizationId: selectedOrganizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'customers.person',
        resourceId: person.id,
        operation: 'custom',
        mutationPayload: payload,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      payload = createSchema.parse(guardResult.modifiedPayload)
    }

    const commandInput = personCompanyLinkCreateSchema.parse({
      personEntityId: person.id,
      companyEntityId: payload.companyId,
      isPrimary: payload.isPrimary,
      tenantId: auth.tenantId,
      organizationId: selectedOrganizationId,
    } satisfies PersonCompanyLinkCreateInput)

    const commandBus = container.resolve('commandBus') as CommandBus
    const { result, logEntry } = await commandBus.execute<PersonCompanyLinkCreateInput, { linkId: string; created: boolean; undeleted: boolean }>(
      'customers.personCompanyLinks.create',
      {
        input: commandInput,
        ctx: {
          container,
          auth,
          organizationScope: null,
          selectedOrganizationId,
          organizationIds: [selectedOrganizationId],
          request: req,
        },
      },
    )

    await guardResult.runAfterSuccess()

    const freshEm = (container.resolve('em') as EntityManager).fork()
    const linkRecord = await findOneWithDecryption(
      freshEm,
      CustomerPersonCompanyLink,
      { id: result.linkId, tenantId: auth.tenantId, organizationId: selectedOrganizationId },
      { populate: ['company'] },
      { tenantId: auth.tenantId, organizationId: selectedOrganizationId },
    )
    const company = linkRecord && typeof linkRecord.company !== 'string' ? linkRecord.company : null
    let displayName = company?.displayName ?? ''
    if (!displayName && !company) {
      const fallbackCompany = await findOneWithDecryption(
        freshEm,
        CustomerEntity,
        { id: payload.companyId, tenantId: auth.tenantId, organizationId: selectedOrganizationId, deletedAt: null },
        undefined,
        { tenantId: auth.tenantId, organizationId: selectedOrganizationId },
      )
      displayName = fallbackCompany?.displayName ?? ''
    }

    const response = NextResponse.json({
      ok: true as const,
      result: {
        id: result.linkId,
        companyId: company?.id ?? payload.companyId,
        displayName,
        isPrimary: linkRecord ? Boolean(linkRecord.isPrimary) : Boolean(payload.isPrimary),
      },
    })
    if (logEntry?.undoToken && logEntry.id && logEntry.commandId) {
      response.headers.set(
        'x-om-operation',
        serializeOperationMetadata({
          id: logEntry.id,
          undoToken: logEntry.undoToken,
          commandId: logEntry.commandId,
          actionLabel: logEntry.actionLabel ?? null,
          resourceKind: logEntry.resourceKind ?? 'customers.personCompanyLink',
          resourceId: logEntry.resourceId ?? result.linkId,
          executedAt: logEntry.createdAt instanceof Date ? logEntry.createdAt.toISOString() : new Date().toISOString(),
        }),
      )
    }
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('customers.errors.validationFailed', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return NextResponse.json({ error: translate('customers.errors.internal', 'Internal server error') }, { status: 500 })
  }
}
