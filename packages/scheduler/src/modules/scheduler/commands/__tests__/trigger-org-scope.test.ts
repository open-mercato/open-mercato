/** @jest-environment node */

import { describe, it, expect, jest } from '@jest/globals'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { resolveScopedSchedulerOrganizationId } from '../../lib/scheduleAccess'
import { buildSchedulerJobsFilters } from '../../api/jobs/buildFilters'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import '../trigger'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'

describe('Scheduler org isolation (#13899: home org A, limited role on org B)', () => {
  it('resolveScopedSchedulerOrganizationId returns org B and never widens back to excluded home org A', () => {
    expect(
      resolveScopedSchedulerOrganizationId({
        auth: { tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [ORG_B], filterIds: [ORG_B] },
      }),
    ).toBe(ORG_B)

    expect(
      resolveScopedSchedulerOrganizationId({
        auth: { tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        selectedOrganizationId: ORG_A,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [ORG_B], filterIds: [ORG_B] },
      }),
    ).toBeNull()

    expect(
      resolveScopedSchedulerOrganizationId({
        auth: { tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          allowedIds: [ORG_B],
          filterIds: [ORG_B],
          selectionRejected: true,
        },
      }),
    ).toBeNull()

    expect(
      resolveScopedSchedulerOrganizationId({
        auth: { tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [ORG_B, ORG_C], filterIds: [ORG_B, ORG_C] },
      }),
    ).toBeNull()

    expect(
      resolveScopedSchedulerOrganizationId({
        auth: { tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [], filterIds: [] },
      }),
    ).toBeNull()

    expect(
      resolveScopedSchedulerOrganizationId({
        auth: { tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: null,
        organizationIds: [ORG_B],
      }),
    ).toBe(ORG_B)

    expect(
      resolveScopedSchedulerOrganizationId({
        auth: { tenantId: TENANT_ID, orgId: null, isSuperAdmin: true },
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: null, filterIds: null },
      }),
    ).toBeNull()
  })

  it('triggerScheduleCommand.buildLog records resolved org B, never excluded home org A', async () => {
    const handler = commandRegistry.get('scheduler.jobs.trigger')
    expect(handler?.buildLog).toBeDefined()

    const log = await handler!.buildLog!({
      input: { id: '55555555-5555-4555-8555-555555555555' },
      result: {
        scheduleId: '55555555-5555-4555-8555-555555555555',
        scheduleName: 'Nightly sync',
        targetType: 'queue',
        target: 'sync',
        outcome: 'enqueued',
        queueJobId: 'job-1',
        error: null,
      },
      ctx: {
        auth: { sub: 'user-a', tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationIds: [ORG_B],
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [ORG_B], filterIds: [ORG_B] },
      } as never,
    })

    expect(log?.tenantId).toBe(TENANT_ID)
    expect(log?.organizationId).toBe(ORG_B)
  })

  it('buildSchedulerJobsFilters never falls back to excluded home org A when organizationScope limits access to org B', async () => {
    const filters = await buildSchedulerJobsFilters(
      {},
      {
        auth: { tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        organizationIds: null,
        organizationScope: { selectedId: null, allowedIds: [ORG_B], filterIds: [ORG_B] },
      },
    )

    expect(filters.$or).toEqual([
      { organization_id: { $eq: ORG_B }, tenant_id: { $eq: TENANT_ID } },
      { organization_id: { $eq: null }, tenant_id: { $eq: TENANT_ID }, scope_type: { $eq: 'tenant' } },
    ])
  })

  it('buildSchedulerJobsFilters fails closed on explicitly empty organizationScope', async () => {
    const filters = await buildSchedulerJobsFilters(
      {},
      {
        auth: { tenantId: TENANT_ID, orgId: ORG_A, isSuperAdmin: false },
        organizationIds: null,
        organizationScope: { selectedId: null, allowedIds: [], filterIds: [] },
      },
    )

    expect(filters).toEqual({ id: { $eq: '00000000-0000-0000-0000-000000000000' } })
  })
})
