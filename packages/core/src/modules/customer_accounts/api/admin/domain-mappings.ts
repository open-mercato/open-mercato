import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { UniqueConstraintViolationException, type FilterQuery } from '@mikro-orm/core'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  validateCrudMutationGuard,
  runCrudMutationGuardAfterSuccess,
} from '@open-mercato/shared/lib/crud/mutation-guard'
import { registerDomainSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import type { DomainMappingService, ResolveResult } from '@open-mercato/core/modules/customer_accounts/services/domainMappingService'
import { DomainMapping } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  MAX_DOMAINS_PER_ORG,
  MAX_VERIFIABLE_HOSTNAME_LENGTH,
  UNVERIFIED_DOMAIN_STATUSES,
  domainOwnershipRecord,
  domainVerificationDeadline,
  hasDomainMappingErrorCode,
  liveDomainMappings,
} from '../../lib/domainMappingLifecycle'

const FEATURE = 'customer_accounts.domain.manage'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [FEATURE] },
  POST: { requireAuth: true, requireFeatures: [FEATURE] },
  DELETE: { requireAuth: true, requireFeatures: [FEATURE] },
}

function isUniqueViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintViolationException) return true
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: string }).code
  if (code === '23505') return true
  const messageRaw = (error as { message?: string }).message
  const message = typeof messageRaw === 'string' ? messageRaw : ''
  return message.toLowerCase().includes('duplicate key')
}

function serializeRecord(record: DomainMapping) {
  const pending = UNVERIFIED_DOMAIN_STATUSES.includes(record.status)
  return {
    id: record.id,
    hostname: record.hostname,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    provider: record.provider,
    status: record.status,
    verifiedAt: record.verifiedAt?.toISOString() ?? null,
    lastDnsCheckAt: record.lastDnsCheckAt?.toISOString() ?? null,
    dnsFailureReason: record.dnsFailureReason ?? null,
    tlsFailureReason: record.tlsFailureReason ?? null,
    tlsRetryCount: record.tlsRetryCount,
    cnameTarget: process.env.CUSTOM_DOMAIN_CNAME_TARGET ?? null,
    aRecordTarget: process.env.CUSTOM_DOMAIN_A_RECORD_TARGET ?? null,
    ownershipRecord: pending && record.hostname.length <= MAX_VERIFIABLE_HOSTNAME_LENGTH ? domainOwnershipRecord(record) : null,
    verificationExpiresAt: pending ? domainVerificationDeadline(record.createdAt).toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt?.toISOString() ?? null,
  }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const rbac = container.resolve('rbacService') as RbacService
  const allowed = await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  })
  if (!allowed) return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 })

  const url = new URL(req.url)
  const orgFilter = url.searchParams.get('organizationId')
  if (orgFilter && !await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
    tenantId: auth.tenantId,
    organizationId: orgFilter,
  })) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 })
  }

  const em = container.resolve('em') as EntityManager
  const where: FilterQuery<DomainMapping> = { tenantId: auth.tenantId, ...liveDomainMappings() }
  if (orgFilter) {
    where.organizationId = orgFilter
  } else {
    const featureAccess = await rbac.resolveFeatureOrganizationAccess(auth.sub, [FEATURE], { tenantId: auth.tenantId })
    if (!featureAccess.unrestricted) {
      const organizations = await findWithDecryption(em, Organization, {
        tenant: auth.tenantId,
        deletedAt: null,
      }, { fields: ['id', 'ancestorIds'] }, { tenantId: auth.tenantId })
      where.organizationId = { $in: featureAccess.filterOrganizationIds(organizations) }
    }
  }
  const records = await findWithDecryption(em, DomainMapping, where, { orderBy: { createdAt: 'desc' } }, {
    tenantId: auth.tenantId,
    organizationId: orgFilter,
  })

  return NextResponse.json({
    ok: true,
    domainMappings: records.map(serializeRecord),
    config: {
      cnameTarget: process.env.CUSTOM_DOMAIN_CNAME_TARGET ?? null,
      aRecordTarget: process.env.CUSTOM_DOMAIN_A_RECORD_TARGET ?? null,
    },
  })
}

<<<<<<< HEAD
=======
async function invalidPayloadResponse(error: z.ZodError) {
  const { translate } = await resolveTranslations()
  const issues = error.flatten((issue) =>
    issue.message === 'customer_accounts.domainMapping.dns.txtNameTooLong'
      ? translate(issue.message)
      : issue.message,
  )
  return NextResponse.json(
    { ok: false, error: 'Invalid request', issues },
    { status: 400 },
  )
}

>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const rbac = container.resolve('rbacService') as RbacService

  const body = await readJsonSafe(req, {})
  const parsed = registerDomainSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'Invalid request', issues: parsed.error.flatten() },
      { status: 400 },
    )
  }
  const allowed = await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
    tenantId: auth.tenantId,
    organizationId: parsed.data.organizationId,
  })
  if (!allowed) return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 })

<<<<<<< HEAD
  const guardResult = await validateCrudMutationGuard(container, {
    tenantId: auth.tenantId,
    organizationId: parsed.data.organizationId,
    userId: auth.sub,
    resourceKind: 'customer_accounts.domain_mapping',
    resourceId: parsed.data.organizationId,
    operation: 'create',
    requestMethod: req.method,
    requestHeaders: req.headers,
    mutationPayload: parsed.data as unknown as Record<string, unknown>,
  })
  if (guardResult && !guardResult.ok) {
    return NextResponse.json(guardResult.body, { status: guardResult.status })
=======
  const registrationGuardInput = {
    resourceKind: 'customer_accounts.domain_mapping',
    resourceId: parsed.data.organizationId,
    operation: 'create' as const,
    mutationPayload: parsed.data as unknown as Record<string, unknown>,
  }
  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: auth.tenantId,
      organizationId: parsed.data.organizationId,
      userId: auth.sub,
    },
    input: registrationGuardInput,
    legacyOperation: 'create',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  let registrationInput = parsed.data
  if (guardResult.modifiedPayload) {
    if (
      guardResult.modifiedPayload.organizationId !== undefined
      && guardResult.modifiedPayload.organizationId !== parsed.data.organizationId
    ) {
      return NextResponse.json({ ok: false, error: 'Invalid request' }, { status: 400 })
    }
    const updated = registerDomainSchema.safeParse({
      ...parsed.data,
      ...guardResult.modifiedPayload,
      organizationId: parsed.data.organizationId,
    })
    if (!updated.success) return invalidPayloadResponse(updated.error)
    registrationInput = updated.data
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
  }

  const service = container.resolve('domainMappingService') as DomainMappingService

  let entity: DomainMapping
  try {
    // service.register normalizes hostname internally — guards may have
    // returned modifiedPayload but the typed runner doesn't expose it,
    // so we rely on the service for the canonical form.
    entity = await service.register({
      ...registrationInput,
      tenantId: auth.tenantId,
    })
  } catch (err: unknown) {
    if (isUniqueViolation(err) || hasDomainMappingErrorCode(err, 'domain_registration_conflict')) {
      const { translate } = await resolveTranslations()
      const limitReached = typeof err === 'object' && err !== null && 'reason' in err && err.reason === 'limit'
      const error = limitReached
        ? translate('customer_accounts.domainMapping.registrationLimit', undefined, { limit: MAX_DOMAINS_PER_ORG })
        : translate('customer_accounts.domainMapping.alreadyClaimed')
      return NextResponse.json({ ok: false, error }, { status: 409 })
    }
    if (hasDomainMappingErrorCode(err, 'domain_mapping_org_scope')) {
      return NextResponse.json(
        { ok: false, error: 'Organization was not found in the current tenant.' },
        { status: 400 },
      )
    }
    return toRouteErrorResponse(err, {
      request: req,
      module: 'customer_accounts',
      code: 'customer_accounts.domain_mapping_register_failed',
      body: (message) => ({ ok: false, error: message }),
    })
  }

<<<<<<< HEAD
  if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
    await runCrudMutationGuardAfterSuccess(container, {
      tenantId: auth.tenantId,
      organizationId: parsed.data.organizationId,
      userId: auth.sub,
      resourceKind: 'customer_accounts.domain_mapping',
      resourceId: entity.id,
      operation: 'create',
      requestMethod: req.method,
      requestHeaders: req.headers,
      metadata: guardResult.metadata ?? null,
    })
  }
=======
  registrationGuardInput.resourceId = entity.id
  await guardResult.runAfterSuccess(entity.id)
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

  return NextResponse.json({ ok: true, domainMapping: serializeRecord(entity) }, { status: 201 })
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const rbac = container.resolve('rbacService') as RbacService

  const url = new URL(req.url)
  const id = url.searchParams.get('id')
  if (!id) return NextResponse.json({ ok: false, error: 'id is required' }, { status: 400 })

  const service = container.resolve('domainMappingService') as DomainMappingService
  const existing = await service.findById(id, { tenantId: auth.tenantId })
  if (!existing) return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 })
  const allowed = await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
    tenantId: auth.tenantId,
    organizationId: existing.organizationId,
  })
  if (!allowed) return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 })

  const guardResult = await validateCrudMutationGuard(container, {
    tenantId: auth.tenantId,
    organizationId: existing.organizationId,
    userId: auth.sub,
    resourceKind: 'customer_accounts.domain_mapping',
    resourceId: id,
    operation: 'delete',
    requestMethod: req.method,
    requestHeaders: req.headers,
  })
  if (guardResult && !guardResult.ok) {
    return NextResponse.json(guardResult.body, { status: guardResult.status })
  }

  try {
    await service.remove(id, {
      tenantId: auth.tenantId,
      expectedUpdatedAt: readOptimisticLockExpected(req),
      container,
    })
  } catch (error: unknown) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    throw error
  }

  if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
    await runCrudMutationGuardAfterSuccess(container, {
      tenantId: auth.tenantId,
      organizationId: existing.organizationId,
      userId: auth.sub,
      resourceKind: 'customer_accounts.domain_mapping',
      resourceId: id,
      operation: 'delete',
      requestMethod: req.method,
      requestHeaders: req.headers,
      metadata: guardResult.metadata ?? null,
    })
  }

  return NextResponse.json({ ok: true })
}

const errorSchema = z.object({ ok: z.literal(false), error: z.string() })
const domainMappingSchema = z.object({
  id: z.string().uuid(),
  hostname: z.string(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  provider: z.literal('traefik'),
  status: z.enum(['pending', 'verified', 'active', 'dns_failed', 'tls_failed']),
  verifiedAt: z.string().nullable(),
  lastDnsCheckAt: z.string().nullable(),
  dnsFailureReason: z.string().nullable(),
  tlsFailureReason: z.string().nullable(),
  tlsRetryCount: z.number().int().nonnegative(),
  cnameTarget: z.string().nullable(),
  aRecordTarget: z.string().nullable(),
  ownershipRecord: z.object({ name: z.string(), value: z.string() }).nullable().optional(),
  verificationExpiresAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerAccounts',
  summary: 'Custom portal domain mappings (admin)',
  methods: {
    GET: {
      summary: 'List domain mappings',
      description: 'Returns custom-domain mappings for authorized organizations in the current tenant, optionally filtered by organization.',
      responses: [
        {
          status: 200,
          description: 'OK',
          schema: z.object({
            ok: z.literal(true),
            domainMappings: z.array(domainMappingSchema),
            config: z.object({
              cnameTarget: z.string().nullable(),
              aRecordTarget: z.string().nullable(),
            }),
          }),
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
      ],
    },
    POST: {
      summary: 'Register a custom domain',
      description: 'Registers a custom domain mapping and returns its DNS ownership record. Unverified registrations expire after 48 hours.',
      requestBody: {
        contentType: 'application/json',
        schema: z.object({
          hostname: z.string(),
          organizationId: z.string().uuid(),
          replacesDomainId: z.string().uuid().optional(),
        }),
      },
      responses: [
        {
          status: 201,
          description: 'Created',
          schema: z.object({ ok: z.literal(true), domainMapping: domainMappingSchema }),
        },
      ],
      errors: [
        { status: 400, description: 'Validation error', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 409, description: 'Conflict', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Remove a custom domain',
      description: 'Removes the domain mapping identified by ?id=. Cache and Traefik routing drain within TTL.',
      responses: [{ status: 200, description: 'OK', schema: z.object({ ok: z.literal(true) }) }],
      errors: [
        { status: 409, description: 'The mapping changed after it was loaded', schema: z.object({ error: z.string(), code: z.literal('optimistic_lock_conflict'), currentUpdatedAt: z.string(), expectedUpdatedAt: z.string() }) },
        { status: 400, description: 'Bad request', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
      ],
    },
  },
}

// Re-export resolve type so tests can import without indirect lookup
export type { ResolveResult }
