import type { EntityManager } from '@mikro-orm/postgresql'
import { requireMfaCommandSudo } from '../lib/mfa-sudo'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { PrincipalType, UserMfaMethod } from '../data/entities'
import { removeMfaMethodSchema } from '../data/validators'
import type { MfaService } from '../services/MfaService'
import { isCustomerPrincipal, normalizePrincipalType, principalFilter, principalFromCommandAuth } from '../lib/mfa-principal'

export const commandId = 'security.mfa.method.remove'

type MfaMethodSnapshot = {
  id: string
  principalType?: PrincipalType
  userId: string
  tenantId: string
  organizationId: string | null
  type: string
  label: string | null
  isActive: boolean
  lastUsedAt: string | null
  deletedAt: string | null
}

type MfaServiceErrorLike = Error & {
  statusCode: number
}

function isMfaServiceError(error: unknown): error is MfaServiceErrorLike {
  if (!(error instanceof Error)) return false
  const maybe = error as Partial<MfaServiceErrorLike>
  return error.name === 'MfaServiceError' && typeof maybe.statusCode === 'number'
}

function toOptionalIso(value: Date | null | undefined): string | null {
  return value instanceof Date ? value.toISOString() : null
}

function captureMethodSnapshot(method: UserMfaMethod): MfaMethodSnapshot {
  return {
    id: method.id,
    principalType: normalizePrincipalType(method.principalType),
    userId: method.userId,
    tenantId: method.tenantId,
    organizationId: method.organizationId ?? null,
    type: method.type,
    label: method.label ?? null,
    isActive: method.isActive,
    lastUsedAt: toOptionalIso(method.lastUsedAt),
    deletedAt: toOptionalIso(method.deletedAt),
  }
}

registerCommand({
  id: commandId,
  isUndoable: false,
  async prepare(rawInput, ctx) {
    const parsed = removeMfaMethodSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CrudHttpError(400, { error: 'Invalid payload', issues: parsed.error.issues })
    }
    const principal = principalFromCommandAuth(ctx.auth)
    if (!principal) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }

    const em = ctx.container.resolve<EntityManager>('em')
    const method = await findOneWithDecryption(em, UserMfaMethod, {
      id: parsed.data.id,
      ...principalFilter(principal),
      deletedAt: null,
    }, undefined, { tenantId: ctx.auth?.tenantId, organizationId: ctx.auth?.orgId })
    return { before: method ? captureMethodSnapshot(method) : null }
  },
  async execute(rawInput, ctx) {
    const principal = principalFromCommandAuth(ctx.auth)
    if (!principal) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }

    const parsed = removeMfaMethodSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CrudHttpError(400, { error: 'Invalid payload', issues: parsed.error.issues })
    }

    if (!isCustomerPrincipal(principal)) {
      await requireMfaCommandSudo(ctx)
    }

    const mfaService = ctx.container.resolve<MfaService>('mfaService')
    try {
      if (isCustomerPrincipal(principal)) {
        const { tenantId, orgId } = ctx.auth ?? {}
        if (!tenantId || !orgId) throw new CrudHttpError(401, { error: 'Unauthorized' })
        await mfaService.removeMethod(principal, parsed.data.id, { tenantId, organizationId: orgId })
      } else {
        await mfaService.removeMethod(principal, parsed.data.id)
      }
      return { ok: true as const }
    } catch (error) {
      if (isMfaServiceError(error)) {
        throw new CrudHttpError(error.statusCode, { error: error.message })
      }
      throw error
    }
  },
  async buildLog({ input, snapshots, ctx }) {
    const { translate } = await resolveTranslations()
    const payload = removeMfaMethodSchema.parse(input)
    const principal = principalFromCommandAuth(ctx.auth)
    const before = (snapshots.before as MfaMethodSnapshot | null) ?? null
    const customerPrincipal = principal && isCustomerPrincipal(principal) ? principal : null
    return {
      replayable: false,
      actionLabel: translate('security.audit.mfa.method.remove', 'Remove MFA method'),
      resourceKind: 'security.mfa_method',
      resourceId: payload.id,
      actorUserId: customerPrincipal ? null : ctx.auth?.sub ?? null,
      tenantId: before?.tenantId ?? null,
      organizationId: before?.organizationId ?? null,
      ...(customerPrincipal
        ? { payload: { principalType: PrincipalType.CUSTOMER_USER, customerUserId: customerPrincipal.id } }
        : {}),
      context: {
        source: 'security.mfa.methods',
      },
    }
  },
})
