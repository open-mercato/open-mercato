import type { ModuleRuntime } from '@open-mercato/shared/modules/runtime'
import { registerRecurringInvoicingScheduleSafely } from './lib/recurringSchedule'

/**
 * Keeps the recurring invoicing system schedule registered on every worker start, so existing
 * deployments and tenants created later get it without re-running `seedDefaults`.
 */
export const runtime: ModuleRuntime = {
  roles: ['worker'],
  async start({ container }) {
    await registerRecurringInvoicingScheduleSafely(container)
  },
}
