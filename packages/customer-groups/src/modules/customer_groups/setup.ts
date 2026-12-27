import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { registerCreditExposureAuditSchedule, registerCustomerGroupsSchedules } from './lib/scheduling'

const logger = createLogger('customer_groups').child({ component: 'setup' })

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['customer_groups.*'],
    admin: ['customer_groups.*'],
    employee: [
      'customer_groups.groups.view',
      'customer_groups.memberships.view',
      'customer_groups.terms.view',
      'customer_groups.credit.view',
      'customer_groups.approvals.view',
    ],
  },

  defaultCustomerRoleFeatures: {
    portal_admin: ['customer_groups.portal.approvals.view', 'customer_groups.portal.approvals.decide'],
    buyer: ['customer_groups.portal.approvals.view'],
  },

  async seedDefaults({ container, tenantId, organizationId }) {
    try {
      await registerCustomerGroupsSchedules(container, { tenantId, organizationId })
    } catch (error) {
      logger.warn('Failed to register customer_groups schedules', { tenantId, err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'customer_groups', code: 'customer_groups.schedules.register_failed' })
    }
  },

  async onOrganizationCreated({ container, tenantId, organizationId }) {
    try {
      await registerCreditExposureAuditSchedule(container, { tenantId, organizationId })
    } catch (error) {
      logger.warn('Failed to register the customer_groups credit exposure audit schedule', { tenantId, organizationId, err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'customer_groups', code: 'customer_groups.schedules.register_failed' })
    }
  },
}

export default setup
