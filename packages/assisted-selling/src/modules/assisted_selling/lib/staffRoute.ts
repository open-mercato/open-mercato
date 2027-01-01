import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, EntityName } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveAssistedSellingOrganizationIds } from './organizationScope'

const logger = createLogger('assisted_selling').child({ component: 'api' })

export type StaffRouteContext = {
  auth?: AuthContext
  params?: Record<string, string | string[] | undefined> | Promise<Record<string, string | string[] | undefined>>
}

export type StaffCaller = {
  container: AppContainer
  auth: NonNullable<AuthContext>
  userId: string
  tenantId: string
  organizationIds: string[] | null
}

/** The staff principal from the dispatcher (`routeCtx.auth`) and its organizations (S9). */
export async function resolveStaffCaller(req: Request, routeCtx: StaffRouteContext | undefined, container: AppContainer): Promise<StaffCaller> {
  const auth = routeCtx?.auth ?? null
  if (!auth?.sub || !auth.tenantId) {
    throw new CrudHttpError(401, { error: 'assisted_selling.errors.unauthorized' })
  }
  const organizationIds = await resolveAssistedSellingOrganizationIds({ container, auth, request: req })
  return { container, auth, userId: auth.sub, tenantId: auth.tenantId, organizationIds }
}

/** A non-uuid `:id` answers `400 invalid_thread_id` (spec §6.1, rev 6.8). */
export async function parseThreadIdParam(routeCtx: StaffRouteContext | undefined): Promise<string> {
  const params = await routeCtx?.params
  const parsed = z.string().uuid().safeParse(params?.id)
  if (!parsed.success) {
    throw new CrudHttpError(400, { error: 'assisted_selling.errors.invalid_thread_id', code: 'invalid_thread_id' })
  }
  return parsed.data
}

/** A non-uuid proposal `:id` answers `400 invalid_proposal_id` (spec §6.10, rev 6.10). */
export async function parseProposalIdParam(routeCtx: StaffRouteContext | undefined): Promise<string> {
  const params = await routeCtx?.params
  const parsed = z.string().uuid().safeParse(params?.id)
  if (!parsed.success) {
    throw new CrudHttpError(400, { error: 'assisted_selling.errors.invalid_proposal_id', code: 'invalid_proposal_id' })
  }
  return parsed.data
}

const MESSAGE_LENGTH_FIELDS = new Set(['body', 'message', 'note'])

function findMessageTooLongMax(issues: z.ZodError['issues']): number | null {
  for (const issue of issues) {
    if (
      issue.code === 'too_big' &&
      issue.origin === 'string' &&
      issue.path.length === 1 &&
      typeof issue.path[0] === 'string' &&
      MESSAGE_LENGTH_FIELDS.has(issue.path[0])
    ) {
      const max = Number(issue.maximum)
      if (Number.isFinite(max) && max > 0) return max
    }
  }
  return null
}

export async function respondWithStaffRouteError(err: unknown, fallbackKey: string, code: string) {
  const { translate } = await resolveTranslations()
  if (isCrudHttpError(err)) {
    return NextResponse.json(
      translateCrudErrorBody(err.body, translate),
      { status: err.status, ...(err.headers ? { headers: err.headers } : {}) },
    )
  }
  if (err instanceof z.ZodError) {
    const maxLength = findMessageTooLongMax(err.issues)
    const error = maxLength !== null
      ? translate('assisted_selling.errors.message_too_long', 'Message cannot exceed {max} characters.', { max: maxLength })
      : translate('assisted_selling.errors.invalidInput', 'Invalid input')
    return NextResponse.json({ error, issues: err.issues }, { status: 400 })
  }
  logger.error(`${code} failed`, { err })
  getTelemetryRuntime()?.reportError(err, { module: 'assisted_selling', code })
  return NextResponse.json({ error: translate(fallbackKey) }, { status: 500 })
}

type CustomerNameRow = { id: string; tenantId: string; organizationId: string; deletedAt?: Date | null; displayName?: string | null }

/** Customer display names through the soft-optional `CustomerEntity` DI token; absent → no names. */
export async function resolveCustomerNames(
  container: AppContainer,
  em: EntityManager,
  tenantId: string,
  decryptionOrganizationId: string | null,
  customerIds: string[],
  organizationIds: string[],
): Promise<Map<string, string | null>> {
  if (customerIds.length === 0 || organizationIds.length === 0) return new Map()
  const customerEntity = tryResolve<EntityName<CustomerNameRow>>(container, 'CustomerEntity')
  if (!customerEntity) return new Map()
  const customers = await findWithDecryption(
    em,
    customerEntity,
    { id: { $in: customerIds }, tenantId, organizationId: { $in: organizationIds }, deletedAt: null },
    { fields: ['id', 'displayName'] },
    { tenantId, organizationId: decryptionOrganizationId },
  )
  return new Map(customers.map((customer) => [customer.id, customer.displayName ?? null]))
}
