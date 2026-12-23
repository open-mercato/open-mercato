import type { AwilixContainer } from 'awilix'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { AdminMutationResult } from '../commands/admin'

type AdminMutation = {
  req: Request
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  organizationId: string | null | undefined
  resourceKind: 'customer_accounts.user' | 'customer_accounts.role'
} & (
  | { operation: 'create'; id?: never; data: Record<string, unknown>; schema: z.ZodType<Record<string, unknown>> }
  | { operation: 'update'; id: string; data: Record<string, unknown>; schema: z.ZodType<Record<string, unknown>> }
  | { operation: 'delete'; id: string; data?: never; schema?: never }
)

export async function runAdminMutation(mutation: AdminMutation) {
  const { req, container, auth, organizationId, resourceKind, operation, id, data, schema } = mutation
  const tenantId = auth.tenantId
  if (!tenantId || !organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ ok: false, error: translate('customer_accounts.admin.errors.insufficientPermissions') }, { status: 403 })
  }

  const organizationScope = { tenantId, selectedId: organizationId, filterIds: [organizationId], allowedIds: [organizationId] }
  const guarded = await runRouteMutationGuards({
    container,
    req,
    auth: { userId: auth.sub, tenantId, organizationId, organizationScope },
    input: { resourceKind, resourceId: id, operation, mutationPayload: data ?? { id } },
  })
  if (!guarded.ok) return guarded.response

  try {
    const payload = schema ? schema.parse({ ...data, ...guarded.modifiedPayload }) : {}
    const ctx = {
      container, auth, organizationScope, selectedOrganizationId: organizationId, organizationIds: [organizationId],
      request: req, adminResourceId: id,
    }
    const commandBus = container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute<Record<string, unknown>, AdminMutationResult>(`${resourceKind}.${operation}`, {
      input: id === undefined ? payload : { ...payload, id },
      ctx,
    })
    await guarded.runAfterSuccess(result.id)
    return NextResponse.json({ ok: true, ...result.response }, { status: operation === 'create' ? 201 : 200 })
  } catch (error) {
    if (error instanceof z.ZodError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({
        ok: false, error: translate('customer_accounts.admin.errors.validationFailed'), details: error.flatten().fieldErrors,
      }, { status: 400 })
    }
    if (isCrudHttpError(error)) {
      const body = error.body.code ? error.body : { ok: false, ...error.body }
      return NextResponse.json(body, { status: error.status, headers: error.headers })
    }
    const rejection = getCommandInterceptorHttpRejection(error)
    if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
    throw error
  }
}
