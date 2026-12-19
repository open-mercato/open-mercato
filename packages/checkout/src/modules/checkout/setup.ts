import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { ensureCheckoutFieldsetsAndDefinitions } from './seed/customFields'
import { seedCheckoutExamples } from './seed/examples'
import { ensureCheckoutSessionSchedules, resolveCheckoutScheduler, stableUuidFromString } from './lib/scheduling'
import { CHECKOUT_EXPIRY_QUEUE } from './workers/transaction-expiry.worker'
export { DEFAULT_CHECKOUT_CUSTOMER_FIELDS } from './lib/defaults'

async function ensureTransactionExpirySchedule(ctx: {
  container: import('awilix').AwilixContainer
  tenantId: string
  organizationId: string
}): Promise<void> {
  const schedulerService = resolveCheckoutScheduler(ctx.container)
  if (!schedulerService) return
  await schedulerService.register({
    id: stableUuidFromString(`checkout:transaction-expiry:${ctx.tenantId}:${ctx.organizationId}`),
    name: 'Checkout transaction expiry',
    description: 'Marks stale checkout transactions as expired and runs usage limit updates.',
    scopeType: 'organization',
    organizationId: ctx.organizationId,
    tenantId: ctx.tenantId,
    scheduleType: 'interval',
    scheduleValue: '10m',
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: CHECKOUT_EXPIRY_QUEUE,
    sourceType: 'module',
    sourceModule: 'checkout',
    isEnabled: true,
  })
}

export const setup: ModuleSetupConfig = {
  async seedDefaults(ctx) {
    await ensureCheckoutFieldsetsAndDefinitions(ctx.em, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })

    await ensureTransactionExpirySchedule(ctx)
    await ensureCheckoutSessionSchedules(ctx.container, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })
  },

  async onOrganizationCreated(ctx) {
    await ensureTransactionExpirySchedule(ctx)
    await ensureCheckoutSessionSchedules(ctx.container, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })
  },

  defaultRoleFeatures: {
    superadmin: ['checkout.*'],
    admin: [
      'checkout.view',
      'checkout.create',
      'checkout.edit',
      'checkout.delete',
      'checkout.viewPii',
      'checkout.export',
      'checkout.sessions.view',
      'checkout.sessions.manage',
    ],
    employee: ['checkout.view', 'checkout.sessions.view'],
  },

  async seedExamples(ctx) {
    await seedCheckoutExamples(ctx)
  },
}

export default setup
