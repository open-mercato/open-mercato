import type { InitSetupContext, ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { registerAssistedSellingSchedules } from './lib/scheduling'

const logger = createLogger('assisted_selling').child({ component: 'setup' })

/**
 * Spec §5.10 (I5, #8462): registration is best-effort and never throws, so the setup of every
 * other module continues. Existing organizations get the schedules through the
 * `assisted_selling.register-schedules` upgrade action.
 */
async function registerSchedulesBestEffort(hook: 'seedDefaults' | 'onOrganizationCreated', ctx: InitSetupContext): Promise<void> {
  const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
  try {
    const registered = await registerAssistedSellingSchedules(ctx.container, scope)
    if (!registered) {
      logger.warn('Scheduler is not enabled; assisted selling idle-close and retention sweeps are not scheduled', { hook, ...scope })
      reportTelemetryError(new Error('[internal] [assisted_selling] schedulerService is not registered'), {
        module: 'assisted_selling',
        code: 'assisted_selling.scheduler_unavailable',
      })
    }
  } catch (error) {
    logger.error('Failed to register assisted selling schedules', { hook, ...scope, err: error })
    reportTelemetryError(error, { module: 'assisted_selling', code: 'assisted_selling.schedule_registration_failed' })
  }
}

// §6.9 (D-R5-7, D-R5-34, D-R5-AS1): employee may view, join and post in conversations, and
// reads proposal carts because GET /threads/:id requires cart.proposals.view (#8405).
// Authoring, attribution and settings stay with admin or are granted by hand.
export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['assisted_selling.*'],
    employee: [
      'assisted_selling.threads.view',
      'assisted_selling.threads.participate',
      'assisted_selling.messages.post',
      'cart.proposals.view',
    ],
  },

  async seedDefaults(ctx) {
    await registerSchedulesBestEffort('seedDefaults', ctx)
  },

  async onOrganizationCreated(ctx) {
    await registerSchedulesBestEffort('onOrganizationCreated', ctx)
  },
}

export default setup
