<<<<<<< HEAD
=======
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  assertActorCanManageUserTarget,
  assertActorCanModifySuperAdminUserTarget,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
>>>>>>> 6a7689bd4b (fix(security): prevent lower-privileged roles from resetting MFA of stronger users (#14607))
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import type { MfaAdminAuthScope, MfaAdminService } from '../services/MfaAdminService'

export const commandId = 'security.admin.mfa.reset'

const commandSchema = z.object({
  userId: z.string().uuid(),
  reason: z.string().min(1),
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

    const mfaAdminService = ctx.container.resolve<MfaAdminService>('mfaAdminService')
    const isSuperAdmin = await resolveIsSuperAdmin({ auth: ctx.auth, container: ctx.container })
<<<<<<< HEAD
    const scope: MfaAdminAuthScope = {
      tenantId: (ctx.auth.tenantId as string | null | undefined) ?? null,
      organizationId: (ctx.auth.orgId as string | null | undefined) ?? null,
      isSuperAdmin,
    }
=======
    const tenantId = (ctx.auth.tenantId as string | null | undefined) ?? null
    const organizationId = (ctx.auth.orgId as string | null | undefined) ?? null
    const em = ctx.container.resolve<EntityManager>('em')
    const rbacService = ctx.container.resolve<RbacService>('rbacService')
    let allowedOrganizationIds: string[] | null | undefined = undefined
    if (!isSuperAdmin) {
      const target = tenantId
        ? await findOneWithDecryption(
            em,
            User,
            { id: parsed.data.userId, tenantId, deletedAt: null },
            undefined,
            { tenantId, organizationId },
          )
        : null
      if (!target) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(404, { error: translate('auth.users.form.errors.notFound', 'User not found') })
      }
      const allowed = await canAccessFeatureOrganization(
        ctx.container,
        ctx.auth.sub,
        tenantId,
        target.organizationId ?? null,
        SECURITY_ADMIN_FEATURE_SETS,
      )
      if (!allowed) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(404, { error: translate('auth.users.form.errors.notFound', 'User not found') })
      }
      allowedOrganizationIds = target.organizationId ? [target.organizationId] : null
    }
    const scope: MfaAdminAuthScope = isSuperAdmin
      ? { tenantId, organizationId, isSuperAdmin: true }
      : { tenantId, organizationId: null, isSuperAdmin: false, allowedOrganizationIds }
    await assertActorCanModifySuperAdminUserTarget({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: ctx.auth.sub,
      tenantId: ctx.auth.tenantId ?? null,
      organizationId: ctx.auth.orgId ?? null,
      targetUserId: parsed.data.userId,
    })
    await assertActorCanManageUserTarget({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: ctx.auth.sub,
      targetUserId: parsed.data.userId,
      targetWhere: !isSuperAdmin && tenantId
        ? { id: parsed.data.userId, tenantId, deletedAt: null }
        : undefined,
    })
>>>>>>> 6a7689bd4b (fix(security): prevent lower-privileged roles from resetting MFA of stronger users (#14607))
    try {
      await mfaAdminService.resetUserMfa(
        ctx.auth.sub,
        parsed.data.userId,
        parsed.data.reason,
        scope,
      )
      return { ok: true as const }
    } catch (error) {
      if (isMfaAdminServiceError(error)) {
        throw new CrudHttpError(error.statusCode, { error: error.message })
      }
      throw error
    }
  },
  async buildLog({ input, ctx }) {
    const { translate } = await resolveTranslations()
    const payload = input as CommandInput
    return {
      actionLabel: translate('security.audit.mfa.reset', 'Reset user MFA'),
      resourceKind: 'security.user_mfa',
      resourceId: payload.userId,
      actorUserId: ctx.auth?.sub ?? null,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.auth?.orgId ?? null,
      payload,
      context: {
        source: 'security.admin.users',
      },
    }
  },
})
