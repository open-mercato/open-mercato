import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { EnforcementAudience } from '../data/constants'
import { enforcementPolicySchema } from '../data/validators'
import {
  enforcementFeatureSets,
  resolveAllowedFeatureOrganizationIds,
} from '../lib/feature-organization-scope'
import type { MfaEnforcementAuthScope, MfaEnforcementService } from '../services/MfaEnforcementService'

export const commandId = 'security.enforcement.create'

const commandSchema = enforcementPolicySchema

type CommandInput = z.infer<typeof commandSchema>

type EnforcementServiceErrorLike = Error & {
  statusCode: number
}

function isEnforcementServiceError(error: unknown): error is EnforcementServiceErrorLike {
  if (!(error instanceof Error)) return false
  const maybe = error as Partial<EnforcementServiceErrorLike>
  return error.name === 'MfaEnforcementServiceError' && typeof maybe.statusCode === 'number'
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

    const enforcementService = ctx.container.resolve<MfaEnforcementService>('mfaEnforcementService')
    const isSuperAdmin = await resolveIsSuperAdmin({ auth: ctx.auth, container: ctx.container })
    const tenantId = (ctx.auth.tenantId as string | null | undefined) ?? null
    const audience = parsed.data.audience ?? EnforcementAudience.BACKOFFICE
    const allowedOrganizationIds = isSuperAdmin
      ? null
      : await resolveAllowedFeatureOrganizationIds(
          ctx.container,
          ctx.auth.sub,
          tenantId,
          enforcementFeatureSets(audience),
        )
    const scope: MfaEnforcementAuthScope = {
      tenantId,
      organizationId: null,
      isSuperAdmin,
      allowedOrganizationIds,
    }
    try {
      const policy = await enforcementService.createPolicy(parsed.data, ctx.auth.sub, scope)
      return { id: policy.id }
    } catch (error) {
      if (isEnforcementServiceError(error)) {
        throw new CrudHttpError(error.statusCode, { error: error.message })
      }
      throw error
    }
  },
  async buildLog({ input, result, ctx }) {
    const { translate } = await resolveTranslations()
    const payload = input as CommandInput
    const commandResult = result as { id: string }
    return {
      actionLabel: translate('security.audit.enforcement.create', 'Create enforcement policy'),
      resourceKind: 'security.enforcement_policy',
      resourceId: commandResult.id,
      tenantId: payload.tenantId ?? null,
      organizationId: payload.organizationId ?? null,
      actorUserId: ctx.auth?.sub ?? null,
      payload,
      context: {
        source: 'security.enforcement',
      },
    }
  },
})
