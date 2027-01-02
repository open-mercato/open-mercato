import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createScopedApiHelpers } from '@open-mercato/shared/lib/api/scoped'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { isFormCompilationError } from '../services/form-version-compiler'
import {
  buildCrudErrorResponse,
  buildScopedCommandContext,
  normalizeScopeId,
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  type AuthorizedMultiOrgScope,
  type ScopeTranslateFn,
} from '../lib/authorizedOrgScope'

const logger = createLogger('forms').child({ component: 'api' })

const { withScopedPayload } = createScopedApiHelpers({
  messages: {
    tenantRequired: { key: 'forms.errors.tenant_required', fallback: 'Tenant context is required' },
    organizationRequired: { key: 'forms.errors.organization_required', fallback: 'Organization context is required' },
  },
})

export { withScopedPayload }

/**
 * Build the per-request CommandRuntimeContext used by single-org forms admin routes.
 *
 * Fails closed when authentication is missing (401), organization selection is
 * rejected (422 + cookie clear on GET, or 403 when feature-rejected), scope is
 * explicitly empty (403), or no single authorized organization resolves (400).
 */
export async function buildFormsRouteContext(req: Request): Promise<{
  ctx: CommandRuntimeContext
  organizationId: string
  tenantId: string
  translate: ScopeTranslateFn
}> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  const translateFn = translate as ScopeTranslateFn
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translateFn('forms.errors.unauthorized', 'Unauthorized'),
    })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope,
    auth,
    request: req,
    translate: translateFn,
  })
  const ctx = buildScopedCommandContext({ container, resolved, request: req })
  return {
    ctx,
    organizationId: resolved.organizationId,
    tenantId: resolved.tenantId,
    translate: translateFn,
  }
}

/**
 * Build the per-request authorized multi-org scope used by collection listing
 * routes (e.g. GET /api/forms) that support All Organizations without falling
 * back to unauthorized organizations.
 */
export async function buildFormsMultiOrgRouteContext(
  req: Request,
  options?: { emptyScopeBehavior?: 'empty' | 'forbid' },
): Promise<{
  container: AwilixContainer
  resolved: AuthorizedMultiOrgScope
  translate: ScopeTranslateFn
}> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  const translateFn = translate as ScopeTranslateFn
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translateFn('forms.errors.unauthorized', 'Unauthorized'),
    })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolved = resolveAuthorizedMultiOrgScope({
    scope,
    auth,
    request: req,
    translate: translateFn,
    emptyScopeBehavior: options?.emptyScopeBehavior ?? 'empty',
  })
  return { container, resolved, translate: translateFn }
}

export function jsonError(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status })
}

export function handleRouteError(scope: string, error: unknown): NextResponse {
  if (isCrudHttpError(error)) {
    return buildCrudErrorResponse(error)
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(error)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  // Every forms admin route validates its payload with a bare `schema.parse(...)`
  // inside the try block this catches, so a rejected payload arrives here as a
  // ZodError. Without this arm it became a 500 while the route's own `openApi`
  // promised 400 — a client could not tell its own bad request from a server
  // fault. Shape matches the CRUD factory and the other core modules that
  // hand-roll this: `{ error, details: issues }` at 400.
  if (error instanceof z.ZodError) {
    return NextResponse.json({ error: 'forms.errors.invalid_payload', details: error.issues }, { status: 400 })
  }
  if (isFormCompilationError(error)) {
    return NextResponse.json(
      { error: 'forms.errors.schema_invalid', code: error.code, path: error.path, message: error.message },
      { status: 422 },
    )
  }
  logger.error('forms route failed', { scope, err: error })
  return NextResponse.json({ error: 'forms.errors.internal' }, { status: 500 })
}

export function attachOperationMetadata(
  response: NextResponse,
  logEntry: {
    id?: string | null
    undoToken?: string | null
    commandId?: string | null
    actionLabel?: string | null
    resourceKind?: string | null
    resourceId?: string | null
    createdAt?: Date | string | null
  } | null | undefined,
  fallbackResourceKind: string,
  fallbackResourceId: string | null,
): NextResponse {
  const id = logEntry?.id
  const undoToken = logEntry?.undoToken
  const commandId = logEntry?.commandId
  if (!undoToken || !id || !commandId) return response
  response.headers.set(
    'x-om-operation',
    serializeOperationMetadata({
      id,
      undoToken,
      commandId,
      actionLabel: logEntry?.actionLabel ?? null,
      resourceKind: logEntry?.resourceKind ?? fallbackResourceKind,
      resourceId: logEntry?.resourceId ?? fallbackResourceId,
      executedAt:
        logEntry?.createdAt instanceof Date
          ? logEntry.createdAt.toISOString()
          : typeof logEntry?.createdAt === 'string'
            ? logEntry.createdAt
            : new Date().toISOString(),
    }),
  )
  return response
}

/**
 * Run registered guards and the legacy DI service before the forms command, then
 * notify the guards that requested an after-success callback.
 */
export async function withMutationGuard<TResult>(opts: {
  ctx: CommandRuntimeContext
  tenantId: string
  organizationId: string | null
  resourceKind: string
  resourceId: string
  operation: 'create' | 'update' | 'delete' | 'custom'
  request: Request
  payload?: Record<string, unknown> | null
  run: (modifiedPayload?: Record<string, unknown>) => Promise<TResult>
}): Promise<TResult> {
  const userId = opts.ctx.auth?.sub ?? null
  if (!userId) {
    throw new CrudHttpError(401, { error: 'forms.errors.unauthorized' })
  }
  const guard = await runRouteMutationGuards({
    container: opts.ctx.container,
    req: opts.request,
    auth: { userId, tenantId: opts.tenantId, organizationId: opts.organizationId },
    legacyOperation: opts.operation,
    input: {
      resourceKind: opts.resourceKind,
      resourceId: opts.resourceId,
      operation: opts.operation,
      mutationPayload: opts.payload,
    },
  })
  if (!guard.ok) throw new CrudHttpError(guard.errorStatus, guard.errorBody)
  const result = await opts.run(guard.modifiedPayload)
  await guard.runAfterSuccess()
  return result
}
