import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  organizationScopeRequiredResponse,
  resolveSingleOrganizationIdOrDeny,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  customerFreeMailDomainsRequestSchema,
  customerFreeMailDomainsUpsertSchema,
  type CustomerFreeMailDomainsUpsertInput,
} from '../../../data/validators'
import {
  DEFAULT_FREE_MAIL_DOMAINS,
  resolveFreeMailPolicy,
  type FreeMailDomainOverrides,
} from '../../../lib/freeMailDomains'
import { readFreeMailDomainOverrides } from '../../../lib/freeMailDomainSettingsStore'
import type { SaveFreeMailDomainsResult } from '../../../commands/settings'

const logger = createLogger('customers')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
}

type HandlerContext = { auth?: AuthContext | null }

type FreeMailDomainsRouteContext = {
  container: AwilixContainer
  ctx: CommandRuntimeContext
  auth: NonNullable<AuthContext>
  tenantId: string
  organizationId: string
}

const freeMailDomainsResponseSchema = z.object({
  defaults: z.array(z.string()),
  additional: z.array(z.string()),
  excluded: z.array(z.string()),
  effective: z.array(z.string()),
  updatedAt: z.string().nullable(),
})

const freeMailDomainsErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

const freeMailDomainsConflictSchema = z.object({
  error: z.string(),
  code: z.string(),
  currentUpdatedAt: z.string(),
  expectedUpdatedAt: z.string(),
})

function buildFreeMailDomainsResponse(overrides: FreeMailDomainOverrides | null) {
  const policy = resolveFreeMailPolicy(overrides)
  return {
    defaults: [...DEFAULT_FREE_MAIL_DOMAINS],
    additional: overrides?.additional ?? [],
    excluded: overrides?.excluded ?? [],
    effective: Array.from(policy.effective).sort((left, right) => left.localeCompare(right)),
    updatedAt: overrides?.updatedAt ?? null,
  }
}

function resolveActorId(auth: NonNullable<AuthContext>): string {
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return 'system'
}

async function resolveRouteContext(
  req: Request,
  context: HandlerContext | undefined,
): Promise<FreeMailDomainsRouteContext | Response> {
  const auth = context?.auth ?? null
  if (!auth || !auth.tenantId) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(401, { error: translate('customers.errors.unauthorized', 'Unauthorized') })
  }
  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth)
  if (!organizationId) return organizationScopeRequiredResponse()

  const ctx: CommandRuntimeContext = {
    container,
    auth,
    organizationScope: scope,
    selectedOrganizationId: organizationId,
    organizationIds: scope?.filterIds ?? (auth.orgId ? [auth.orgId] : null),
    request: req,
  }
  return { container, ctx, auth, tenantId: scope?.tenantId ?? auth.tenantId, organizationId }
}

export async function GET(req: Request, context?: HandlerContext) {
  try {
    const resolved = await resolveRouteContext(req, context)
    if (resolved instanceof Response) return resolved
    const em = resolved.container.resolve('em') as EntityManager
    const overrides = await readFreeMailDomainOverrides(em, {
      tenantId: resolved.tenantId,
      organizationId: resolved.organizationId,
    })
    return NextResponse.json(buildFreeMailDomainsResponse(overrides))
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('customers.settings.free-mail-domains.get failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customers', code: 'customers.free_mail_domains_get_failed' })
    return NextResponse.json(
      { error: translate('customers.settings.freeMailDomains.loadFailed', 'Failed to load free-mail domain settings') },
      { status: 500 },
    )
  }
}

export async function PUT(req: Request, context?: HandlerContext) {
  try {
    const resolved = await resolveRouteContext(req, context)
    if (resolved instanceof Response) return resolved
    const { container, ctx, auth, tenantId, organizationId } = resolved

    const parsedBody = customerFreeMailDomainsRequestSchema.safeParse(await readJsonSafe(req, {}))
    if (!parsedBody.success) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate('customers.errors.validationFailed', 'Validation failed'),
          fieldErrors: Object.fromEntries(
            parsedBody.error.issues.map((issue) => [
              issue.path.map(String).join('.') || 'body',
              issue.path.length > 1
                ? translate('customers.settings.freeMailDomains.invalidDomain', 'Enter a valid domain name, for example example.com')
                : issue.code === 'too_big'
                  ? translate('customers.settings.freeMailDomains.tooMany', 'Up to 500 domains are allowed')
                  : translate('customers.errors.validationFailed', 'Validation failed'),
            ]),
          ),
        },
        { status: 400 },
      )
    }

    let input: CustomerFreeMailDomainsUpsertInput = customerFreeMailDomainsUpsertSchema.parse({
      ...parsedBody.data,
      tenantId,
      organizationId,
    })

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: { tenantId, organizationId, userId: resolveActorId(auth) },
      input: {
        resourceKind: 'customers.settings',
        resourceId: organizationId,
        operation: 'update',
        mutationPayload: input,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      input = customerFreeMailDomainsUpsertSchema.parse({
        ...guardResult.modifiedPayload,
        tenantId,
        organizationId,
      })
    }

    const commandBus = container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<CustomerFreeMailDomainsUpsertInput, SaveFreeMailDomainsResult>(
      'customers.settings.save_free_mail_domains',
      { input, ctx },
    )

    await guardResult.runAfterSuccess()

    return NextResponse.json(buildFreeMailDomainsResponse(result.overrides))
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('customers.settings.free-mail-domains.put failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customers', code: 'customers.free_mail_domains_save_failed' })
    return NextResponse.json(
      { error: translate('customers.settings.freeMailDomains.saveFailed', 'Failed to save free-mail domain settings') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Customer free-mail domain policy',
  methods: {
    GET: {
      summary: 'Retrieve free-mail domains',
      description: 'Returns the default free-mail domains, the organization overrides, and the effective list used to decide which email domains never suggest a company.',
      responses: [
        { status: 200, description: 'Current free-mail domain policy', schema: freeMailDomainsResponseSchema },
        { status: 401, description: 'Unauthorized', schema: freeMailDomainsErrorSchema },
        { status: 400, description: 'Organization context missing', schema: freeMailDomainsErrorSchema },
        { status: 403, description: 'Missing feature or organization access', schema: freeMailDomainsErrorSchema },
        { status: 500, description: 'Unexpected failure while loading the policy', schema: freeMailDomainsErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update free-mail domains',
      description: 'Replaces the organization additions to and exclusions from the default free-mail domain list. Send the optimistic lock header built from the last read updatedAt to detect concurrent edits.',
      requestBody: {
        contentType: 'application/json',
        schema: customerFreeMailDomainsRequestSchema,
      },
      responses: [
        { status: 200, description: 'Updated free-mail domain policy', schema: freeMailDomainsResponseSchema },
        { status: 400, description: 'Invalid domain entries or organization context missing', schema: freeMailDomainsErrorSchema },
        { status: 401, description: 'Unauthorized', schema: freeMailDomainsErrorSchema },
        { status: 403, description: 'Missing feature or organization access', schema: freeMailDomainsErrorSchema },
        { status: 409, description: 'The policy was changed by someone else', schema: freeMailDomainsConflictSchema },
        { status: 500, description: 'Unexpected failure while saving the policy', schema: freeMailDomainsErrorSchema },
      ],
    },
  },
}
