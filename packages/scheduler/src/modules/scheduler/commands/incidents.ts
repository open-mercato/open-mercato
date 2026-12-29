import type { EntityManager } from '@mikro-orm/postgresql'
import type { z } from 'zod'
import { checkLiveInstallationSuperAdmin } from '@open-mercato/shared/lib/auth/installationSuperAdmin'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { occurrenceIncidentResolutionSchema } from '../data/validators.js'
import { resolveOccurrenceIncident } from '../lib/occurrenceIncidents.js'

type ResolveIncidentInput = z.infer<typeof occurrenceIncidentResolutionSchema>

const resolveIncident: CommandHandler<ResolveIncidentInput, boolean> = {
  id: 'scheduler.incidents.resolve',
  isUndoable: false,
  async execute(raw, ctx) {
    const input = occurrenceIncidentResolutionSchema.parse(raw)
    const tenantId = ctx.auth?.tenantId
    const actorId = ctx.auth?.sub
    if (!tenantId || !actorId || tenantId !== ctx.organizationScope?.tenantId
      || !await checkLiveInstallationSuperAdmin(ctx.container, ctx.auth)) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, { error: translate('scheduler.error.access_denied') })
    }
    return resolveOccurrenceIncident(ctx.container.resolve<EntityManager>('em'), {
      tenantId, organizationId: ctx.selectedOrganizationId, organizationIds: ctx.organizationIds,
    }, { id: input.id, actorId, outcome: input.outcome })
  },
  async buildLog({ input, ctx, result }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('scheduler.incidents.confirm_action'),
      resourceKind: 'scheduler.scheduled_job_occurrence',
      resourceId: input.id,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId,
      payload: { outcome: input.outcome, changed: result },
    }
  },
}

registerCommand(resolveIncident)
