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
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { registerDomainSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import type { DomainMappingService, ResolveResult } from '@open-mercato/core/modules/customer_accounts/services/domainMappingService'
import { DomainMapping } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  DOMAIN_LIMIT_MESSAGE,
  DOMAIN_UNAVAILABLE_MESSAGE,
  MAX_DOMAINS_PER_ORG,
  MAX_VERIFIABLE_HOSTNAME_LENGTH,
  UNVERIFIED_DOMAIN_STATUSES,
  domainOwnershipRecord,
  domainVerificationDeadline,
  hasDomainMappingErrorCode,
  liveDomainMappings,
} from '../../lib/domainMappingLifecycle'

const FEATURE = 'customer_accounts.domain.manage'
const uuidSchema = z.string().uuid()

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

async function forbiddenResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    {
      ok: false,
      error: translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions'),
    },
    { status: 403 },
  )
}

async function resolveDomainMappingRequestScope(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  req: Request,
): Promise<
  | { ok: true; scope: OrganizationScope; tenantId: string }
  | { ok: false; response: NextResponse }
> {
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
    return { ok: false, response: await forbiddenResponse() }
  }
  if (scope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = req.method === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          error: translate(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422, ...(headers ? { headers } : {}) },
      ),
    }
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { ok: false, response: await forbiddenResponse() }
  }
  const tenantId = scope.tenantId ?? auth.tenantId
  if (!tenantId) {
    return { ok: false, response: NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 }) }
  }
  return { ok: true, scope, tenantId }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const resolvedScope = await resolveDomainMappingRequestScope(container, auth, req)
  if (!resolvedScope.ok) return resolvedScope.response
  const { scope: organizationScope, tenantId } = resolvedScope

  const rbac = container.resolve('rbacService') as RbacService
  const url = new URL(req.url)
  const orgFilter = url.searchParams.get('organizationId')?.trim() || null

  const em = container.resolve('em') as EntityManager
  const where: FilterQuery<DomainMapping> = { tenantId, ...liveDomainMappings() }
  let decryptionOrgId: string | null = null

  if (orgFilter) {
    if (!uuidSchema.safeParse(orgFilter).success) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          ok: false,
          error: translate('customer_accounts.domainMapping.errors.invalidOrganizationId', 'Invalid organization ID'),
        },
        { status: 400 },
      )
    }
    if (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(orgFilter)) {
      return forbiddenResponse()
    }
    const allowed = await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
      tenantId,
      organizationId: orgFilter,
    })
    if (!allowed) {
      return forbiddenResponse()
    }
    where.organizationId = orgFilter
    decryptionOrgId = orgFilter
  } else {
    const rbacOrganizationId = organizationScope.selectedId
      ?? (Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length === 1
        ? organizationScope.filterIds[0]
        : null)
    if (rbacOrganizationId) {
      const allowed = await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
        tenantId,
        organizationId: rbacOrganizationId,
      })
      if (!allowed) {
        return forbiddenResponse()
      }
    }

    const featureAccess = await rbac.resolveFeatureOrganizationAccess(auth.sub, [FEATURE], { tenantId })
    if (featureAccess.unrestricted) {
      if (Array.isArray(organizationScope.filterIds)) {
        where.organizationId = { $in: organizationScope.filterIds }
        decryptionOrgId = organizationScope.selectedId
      }
    } else {
      const organizations = await findWithDecryption(em, Organization, {
        tenant: tenantId,
        deletedAt: null,
      }, { fields: ['id', 'ancestorIds'] }, { tenantId })
      const featureAuthorizedIds = featureAccess.filterOrganizationIds(organizations)
      const scopedIds = Array.isArray(organizationScope.filterIds)
        ? featureAuthorizedIds.filter((id) => organizationScope.filterIds!.includes(id))
        : featureAuthorizedIds
      if (!rbacOrganizationId && scopedIds.length === 0) {
        return forbiddenResponse()
      }
      where.organizationId = { $in: scopedIds }
      decryptionOrgId = organizationScope.selectedId
    }
  }

  const records = await findWithDecryption(em, DomainMapping, where, { orderBy: { createdAt: 'desc' } }, {
    tenantId,
    organizationId: decryptionOrgId,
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

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const resolvedScope = await resolveDomainMappingRequestScope(container, auth, req)
  if (!resolvedScope.ok) return resolvedScope.response
  const { scope: organizationScope, tenantId } = resolvedScope

  const rbac = container.resolve('rbacService') as RbacService

  const body = await readJsonSafe(req, {})
  const parsed = registerDomainSchema.safeParse(body)
  if (!parsed.success) return invalidPayloadResponse(parsed.error)
  if (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(parsed.data.organizationId)) {
    return forbiddenResponse()
  }
  const allowed = await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
    tenantId,
    organizationId: parsed.data.organizationId,
  })
  if (!allowed) return forbiddenResponse()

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
      tenantId,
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
  }

  const service = container.resolve('domainMappingService') as DomainMappingService

  let entity: DomainMapping
  try {
    entity = await service.register({
      ...registrationInput,
      tenantId,
    })
  } catch (err: unknown) {
    if (isUniqueViolation(err) || hasDomainMappingErrorCode(err, 'domain_registration_conflict')) {
      const { translate } = await resolveTranslations()
      const limitReached = typeof err === 'object' && err !== null && 'reason' in err && err.reason === 'limit'
      const error = limitReached
        ? translate('customer_accounts.domainMapping.registrationLimit', DOMAIN_LIMIT_MESSAGE, { limit: MAX_DOMAINS_PER_ORG })
        : translate('customer_accounts.domainMapping.alreadyClaimed', DOMAIN_UNAVAILABLE_MESSAGE)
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

  registrationGuardInput.resourceId = entity.id
  await guardResult.runAfterSuccess(entity.id)

  return NextResponse.json({ ok: true, domainMapping: serializeRecord(entity) }, { status: 201 })
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const resolvedScope = await resolveDomainMappingRequestScope(container, auth, req)
  if (!resolvedScope.ok) return resolvedScope.response
  const { scope: organizationScope, tenantId } = resolvedScope

  const rbac = container.resolve('rbacService') as RbacService

  const url = new URL(req.url)
  const id = url.searchParams.get('id')
  if (!id) return NextResponse.json({ ok: false, error: 'id is required' }, { status: 400 })
  if (!uuidSchema.safeParse(id).success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        ok: false,
        error: translate('customer_accounts.domainMapping.errors.invalidId', 'Invalid domain mapping ID'),
      },
      { status: 400 },
    )
  }

  const service = container.resolve('domainMappingService') as DomainMappingService
  const existing = await service.findById(id, { tenantId })
  if (!existing) return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 })
  if (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(existing.organizationId)) {
    return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 })
  }
  const allowed = await rbac.userHasAllFeatures(auth.sub, [FEATURE], {
    tenantId,
    organizationId: existing.organizationId,
  })
  if (!allowed) return forbiddenResponse()

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId,
      organizationId: existing.organizationId,
      userId: auth.sub,
    },
    input: {
      resourceKind: 'customer_accounts.domain_mapping',
      resourceId: id,
      operation: 'delete',
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  try {
    await service.remove(id, {
      tenantId,
      expectedUpdatedAt: readOptimisticLockExpected(req),
      container,
    })
  } catch (error: unknown) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    throw error
  }

  await guardResult.runAfterSuccess()

  return NextResponse.json({ ok: true })
}

const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() })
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
      query: z.object({ organizationId: z.string().uuid().optional() }),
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
        { status: 400, description: 'Invalid organizationId', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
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
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Remove a custom domain',
      description: 'Removes the domain mapping identified by ?id=. Cache and Traefik routing drain within TTL.',
      query: z.object({ id: z.string().uuid() }),
      responses: [{ status: 200, description: 'OK', schema: z.object({ ok: z.literal(true) }) }],
      errors: [
        { status: 409, description: 'The mapping changed after it was loaded', schema: z.object({ error: z.string(), code: z.literal('optimistic_lock_conflict'), currentUpdatedAt: z.string(), expectedUpdatedAt: z.string() }) },
        { status: 400, description: 'Bad request', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
      ],
    },
  },
}

// Re-export resolve type so tests can import without indirect lookup
export type { ResolveResult }
