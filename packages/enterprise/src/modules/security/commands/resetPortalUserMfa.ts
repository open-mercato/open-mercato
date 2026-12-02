import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { PrincipalType } from '../data/constants'
import { portalMfaAdminResetSchema } from '../data/validators'
import type { MfaAdminService } from '../services/MfaAdminService'
import type { CustomerMfaPrincipalResolver } from '../services/CustomerMfaPrincipalResolver'

export const commandId = 'security.admin.portal_mfa.reset'

const commandSchema = portalMfaAdminResetSchema.extend({
  customerUserId: z.string().uuid(),
})

type CommandInput = z.infer<typeof commandSchema>

type MfaAdminServiceErrorLike = Error & {
  statusCode: number
}

function isMfaAdminServiceError(error: unknown): error is MfaAdminServiceErrorLike {
  if (!(error instanceof Error)) return false
  const maybe = error as Partial<MfaAdminServiceErrorLike>
  return error.name === 'MfaAdminServiceError' && typeof maybe.statusCode === 'number'
}

function normalizeTenantId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

registerCommand({
  id: commandId,
  async execute(rawInput, ctx) {
    if (!ctx.auth?.sub) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }

    const parsed = commandSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CrudHttpError(400, { error: 'Invalid payload', issues: parsed.error.issues })
    }

    const tenantId = normalizeTenantId(ctx.auth.tenantId)
    const resolver = tryResolve<CustomerMfaPrincipalResolver>(ctx.container, 'customerMfaPrincipalResolver') ?? null
    if (!tenantId || !resolver || !resolver.isAvailable()) {
      throw new CrudHttpError(404, { error: 'User not found' })
    }

    const customerUser = await resolver.findTenantUser(parsed.data.customerUserId, tenantId)
    if (!customerUser || customerUser.tenantId !== tenantId) {
      throw new CrudHttpError(404, { error: 'User not found' })
    }

    const mfaAdminService = ctx.container.resolve<MfaAdminService>('mfaAdminService')
    try {
      await mfaAdminService.resetPrincipalMfa(
        { type: PrincipalType.CUSTOMER_USER, id: customerUser.id },
        {
          reason: parsed.data.reason,
          actorId: ctx.auth.sub,
          tenantId,
          organizationId: customerUser.organizationId ?? null,
        },
      )
    } catch (error) {
      if (isMfaAdminServiceError(error)) {
        throw new CrudHttpError(error.statusCode, { error: error.message })
      }
      throw error
    }

    const sessionService = resolver.getSessionService()
    if (sessionService) {
      await sessionService.revokeAllUserSessions(customerUser.id)
    }

    return { ok: true as const }
  },
  async buildLog({ input, ctx }) {
    const { translate } = await resolveTranslations()
    const payload = input as CommandInput
    return {
      actionLabel: translate('security.audit.portalMfa.reset', 'Reset customer user MFA'),
      resourceKind: 'security.customer_user_mfa',
      resourceId: payload.customerUserId,
      actorUserId: ctx.auth?.sub ?? null,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.auth?.orgId ?? null,
      payload,
      context: {
        source: 'security.admin.portal_users',
      },
    }
  },
})
