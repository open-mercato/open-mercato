/**
 * Regression test for the manual-trigger 404 on system-scoped schedules.
 *
 * `POST /api/scheduler/trigger` and `GET /api/scheduler/jobs/[id]/executions` used to fold
 * the actor's tenant/org into the lookup, so a schedule with `tenantId === null` and
 * `organizationId === null` never matched and both routes answered 404 — for a super admin
 * too — leaving their own system-scope branch unreachable. This exercises the real
 * `resolveScheduleAccess` both routes now call.
 */

<<<<<<< HEAD
import { describe, it, expect } from '@jest/globals'
import { resolveScheduleAccess, type ScheduleScopeSubject } from '../scheduleAccess'
=======
import { describe, it, expect, jest } from '@jest/globals'
import {
  hasAllOrganizationsAccess,
  resolveScheduleAccess,
  resolveScheduleRequestScope,
  type ScheduleOrganizationScope,
  type ScheduleScopeSubject,
} from '../scheduleAccess'
>>>>>>> 0ad04f451c (fix(scheduler): require all-organization access for tenant-wide schedule mutations (#13945) (#14487))

const systemSchedule: ScheduleScopeSubject = { scopeType: 'system', tenantId: null, organizationId: null }
const tenantSchedule: ScheduleScopeSubject = { scopeType: 'tenant', tenantId: 't1', organizationId: null }
const orgSchedule: ScheduleScopeSubject = { scopeType: 'organization', tenantId: 't1', organizationId: 'o1' }

describe('resolveScheduleAccess — system-scoped schedules', () => {
  it('allows a super admin whose session carries a tenant and an organization', () => {
    expect(
      resolveScheduleAccess(systemSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: true }),
    ).toBe('allowed')
  })

  it('allows a super admin whose session carries no tenant', () => {
    expect(
      resolveScheduleAccess(systemSchedule, { tenantId: null, orgId: null, isSuperAdmin: true }),
    ).toBe('allowed')
  })

  it('forbids a non-super-admin instead of hiding the schedule behind a 404', () => {
    expect(
      resolveScheduleAccess(systemSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }),
    ).toBe('forbidden')
  })

  it('forbids an actor missing the isSuperAdmin flag even when a role is named "superadmin"', () => {
    expect(
      resolveScheduleAccess(systemSchedule, { tenantId: 't1', orgId: 'o1' }),
    ).toBe('forbidden')
  })

  it('forbids an unauthenticated-shaped actor', () => {
    expect(resolveScheduleAccess(systemSchedule, null)).toBe('forbidden')
  })
})

/**
 * `ensureCanManageSystemScopedJob` in commands/jobs.ts treats a row as system-scoped when
 * `scopeType === 'system' || tenantId == null`. Update, delete, trigger and executions must
 * not disagree about what a system-scoped row is, so the same test is applied here — including
 * for the inconsistent rows the create validator's scope refinement should never produce.
 */
describe('resolveScheduleAccess — system-scope classification matches commands/jobs.ts', () => {
  it('treats a null tenant as system-scoped even when an organization is set', () => {
    expect(
      resolveScheduleAccess(
        { scopeType: 'organization', tenantId: null, organizationId: 'o1' },
        { tenantId: 't1', orgId: 'o1', isSuperAdmin: false },
      ),
    ).toBe('forbidden')
  })

  it('treats scopeType "system" as system-scoped even when a tenant is set', () => {
    expect(
      resolveScheduleAccess(
        { scopeType: 'system', tenantId: 't1', organizationId: null },
        { tenantId: 't1', orgId: 'o1', isSuperAdmin: false },
      ),
    ).toBe('forbidden')
  })

  // 403 here would tell an actor in t1 that the id exists in t2. Only a genuinely
  // tenant-less row is allowed to answer `forbidden`.
  it('does not disclose a tenant-bound "system" row across a tenant boundary', () => {
    expect(
      resolveScheduleAccess(
        { scopeType: 'system', tenantId: 't2', organizationId: null },
        { tenantId: 't1', orgId: 'o1', isSuperAdmin: false },
      ),
    ).toBe('not_found')
  })

  it('still classifies by nullability when scopeType is absent', () => {
    expect(
      resolveScheduleAccess({ tenantId: null, organizationId: null }, { tenantId: 't1', isSuperAdmin: false }),
    ).toBe('forbidden')
  })
})

describe('resolveScheduleAccess — tenant isolation', () => {
  it('reports another tenant\'s schedule as not_found, never forbidden', () => {
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't2', orgId: 'o2', isSuperAdmin: false }),
    ).toBe('not_found')
  })

  it('hides another tenant\'s schedule from a super admin scoped to a different tenant', () => {
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't2', orgId: 'o2', isSuperAdmin: true }),
    ).toBe('not_found')
  })

  it('fails closed for a non-super-admin whose tenant could not be resolved', () => {
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: null, orgId: null, isSuperAdmin: false }),
    ).toBe('not_found')
  })

  // The exact shape the replaced lookup leaked: with no tenant clause applied, the filter
  // `{ id, deletedAt: null, organizationId: 'o1' }` matched org-bound rows in ANY tenant.
  it('closes the cross-tenant leak for an actor with an org but no resolvable tenant', () => {
    expect(
      resolveScheduleAccess(
        { scopeType: 'organization', tenantId: 't2', organizationId: 'o1' },
        { tenantId: null, orgId: 'o1', isSuperAdmin: false },
      ),
    ).toBe('not_found')
  })

  // buildSchedulerJobsFilters returns an unmatchable filter when the tenant is falsy, for
  // super admins too, so such an actor cannot see this row in the list either.
  it('fails closed for a super admin whose tenant could not be resolved', () => {
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: null, orgId: null, isSuperAdmin: true }),
    ).toBe('not_found')
  })
})

describe('resolveScheduleAccess — organization isolation', () => {
  it('reports another organization\'s schedule in the same tenant as not_found', () => {
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: 'o2', isSuperAdmin: false }),
    ).toBe('not_found')
  })

  it('allows the owning organization', () => {
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }),
    ).toBe('allowed')
  })

  // Inherited from the lookup this helper replaces, which omitted the organization clause
  // entirely when the actor carried no orgId. The list endpoint hides the row in this case
  // (its organization branch needs at least one id), so the two paths disagree. Pinned here
  // to document the divergence, not to endorse it — narrowing it is a separate change.
  it('allows an actor with no selected organization to reach an org-bound schedule in its tenant', () => {
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: null, isSuperAdmin: false }),
    ).toBe('allowed')
  })

  it('keeps a tenant-scoped schedule visible to an org-bound actor in that tenant', () => {
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }),
    ).toBe('allowed')
  })

  it('does not treat an undefined organizationId as a distinct organization', () => {
    expect(
      resolveScheduleAccess({ scopeType: 'tenant', tenantId: 't1' }, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }),
    ).toBe('allowed')
  })
<<<<<<< HEAD
=======

  it('requires scopeType "tenant" for an org-null non-system schedule, matching buildFilters.ts', () => {
    expect(
      resolveScheduleAccess(
        { scopeType: 'organization', tenantId: 't1', organizationId: null },
        { tenantId: 't1', orgId: 'o1', isSuperAdmin: false },
      ),
    ).toBe('not_found')
    expect(
      resolveScheduleAccess(
        { tenantId: 't1', organizationId: null },
        { tenantId: 't1', orgId: 'o1', isSuperAdmin: false },
      ),
    ).toBe('not_found')
  })
})

describe('resolveScheduleAccess — resolved OrganizationScope (#5385)', () => {
  it('allows an org-bound schedule in a child or secondary organization included in filterIds', () => {
    const scope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: 'o-parent',
      filterIds: ['o-parent', 'o1'],
      allowedIds: ['o-parent', 'o1'],
    }
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: 'o-home', isSuperAdmin: false }, scope),
    ).toBe('allowed')
  })

  it('allows a switched non-home organization when resolved scope selects it', () => {
    const scope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: 'o1',
      filterIds: ['o1'],
      allowedIds: ['o-home', 'o1'],
    }
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: 'o-home', isSuperAdmin: false }, scope),
    ).toBe('allowed')
    expect(
      resolveScheduleAccess(
        { scopeType: 'organization', tenantId: 't1', organizationId: 'o-home' },
        { tenantId: 't1', orgId: 'o-home', isSuperAdmin: false },
        scope,
      ),
    ).toBe('not_found')
  })

  it('allows any org-bound schedule in the matched tenant under unrestricted All organizations scope', () => {
    const scope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    }
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: null, isSuperAdmin: false }, scope),
    ).toBe('allowed')
    expect(
      resolveScheduleAccess(
        { scopeType: 'organization', tenantId: 't2', organizationId: 'o1' },
        { tenantId: 't1', orgId: null, isSuperAdmin: false },
        scope,
      ),
    ).toBe('not_found')
  })

  it('enforces allowedIds when filterIds is null', () => {
    const scope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: null,
      filterIds: null,
      allowedIds: ['o1', 'o2'],
    }
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: null, isSuperAdmin: false }, scope),
    ).toBe('allowed')
    expect(
      resolveScheduleAccess(
        { scopeType: 'organization', tenantId: 't1', organizationId: 'o3' },
        { tenantId: 't1', orgId: null, isSuperAdmin: false },
        scope,
      ),
    ).toBe('not_found')
  })

  it('fails closed for both org-bound and tenant-scoped schedules on an explicit empty scope', () => {
    const emptyFilterScope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: null,
      filterIds: [],
      allowedIds: ['o1'],
    }
    const emptyAllowedScope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: null,
      filterIds: null,
      allowedIds: [],
    }
    for (const scope of [emptyFilterScope, emptyAllowedScope]) {
      expect(
        resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }, scope),
      ).toBe('not_found')
      expect(
        resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }, scope),
      ).toBe('not_found')
    }
  })

  it('fails closed if a malformed scope omits allowedIds at runtime', () => {
    const malformedScope = {
      tenantId: 't1',
      selectedId: null,
      filterIds: null,
    } as unknown as ScheduleOrganizationScope
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: null, isSuperAdmin: false }, malformedScope),
    ).toBe('not_found')
  })

  it('prefers the resolved scope tenantId over the raw actor tenantId', () => {
    const scope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: 'o1',
      filterIds: ['o1'],
      allowedIds: null,
    }
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't-other', orgId: null, isSuperAdmin: true }, scope),
    ).toBe('allowed')
  })

  it('fails closed when an explicit scope resolves tenantId as null, even if actor carries a tenantId', () => {
    const unresolvedTenantScope: ScheduleOrganizationScope = {
      tenantId: null,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    }
    expect(
      resolveScheduleAccess(orgSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }, unresolvedTenantScope),
    ).toBe('not_found')
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: true }, unresolvedTenantScope),
    ).toBe('not_found')
    expect(
      resolveScheduleAccess(systemSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: true }, unresolvedTenantScope),
    ).toBe('allowed')
  })
})

describe('resolveScheduleAccess — tenant-wide mutation/trigger guard (#13945)', () => {
  const mutateOpts = { requireAllOrganizationsForTenantScope: true } as const

  it('forbids an org-limited admin from mutating/triggering a tenant-wide schedule while keeping read access allowed', () => {
    const restrictedScope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: 'o1',
      filterIds: ['o1'],
      allowedIds: ['o1'],
    }
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }, restrictedScope),
    ).toBe('allowed')
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }, restrictedScope, mutateOpts),
    ).toBe('forbidden')
  })

  it('forbids a multi-org restricted admin (subset, not all organizations) on a tenant-wide schedule', () => {
    const subsetScope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: null,
      filterIds: null,
      allowedIds: ['o1', 'o2'],
    }
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: null, isSuperAdmin: false }, subsetScope, mutateOpts),
    ).toBe('forbidden')
  })

  it('allows an all-organizations admin on a tenant-wide schedule whether viewing one org or All organizations', () => {
    const homeOrgView: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: 'o1',
      filterIds: ['o1'],
      allowedIds: null,
    }
    const allOrgsView: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    }
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }, homeOrgView, mutateOpts),
    ).toBe('allowed')
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: null, isSuperAdmin: false }, allOrgsView, mutateOpts),
    ).toBe('allowed')
  })

  it('allows a super admin on a tenant-wide schedule in the matched tenant', () => {
    const scope: ScheduleOrganizationScope = {
      tenantId: 't1',
      selectedId: 'o1',
      filterIds: ['o1'],
      allowedIds: null,
    }
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: true }, scope, mutateOpts),
    ).toBe('allowed')
  })

  it('returns not_found across tenants even when requireAllOrganizationsForTenantScope is enabled', () => {
    const restrictedOtherTenant: ScheduleOrganizationScope = {
      tenantId: 't2',
      selectedId: 'o2',
      filterIds: ['o2'],
      allowedIds: ['o2'],
    }
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't2', orgId: 'o2', isSuperAdmin: false }, restrictedOtherTenant, mutateOpts),
    ).toBe('not_found')
  })

  it('fails closed when scope is malformed or omitted for an org-bound actor', () => {
    const malformedScope = {
      tenantId: 't1',
      selectedId: null,
      filterIds: null,
    } as unknown as ScheduleOrganizationScope
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: null, isSuperAdmin: false }, malformedScope, mutateOpts),
    ).toBe('forbidden')
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: 'o1', isSuperAdmin: false }, null, mutateOpts),
    ).toBe('forbidden')
    expect(
      resolveScheduleAccess(
        tenantSchedule,
        { tenantId: 't1', orgId: null, isSuperAdmin: false },
        null,
        { requireAllOrganizationsForTenantScope: true, organizationIds: ['o1'] },
      ),
    ).toBe('forbidden')
    expect(
      resolveScheduleAccess(tenantSchedule, { tenantId: 't1', orgId: null, isSuperAdmin: false }, null, mutateOpts),
    ).toBe('allowed')
  })

  it('hasAllOrganizationsAccess rejects explicit empty filterIds, missing actor, or missing/blank tenantId', () => {
    expect(hasAllOrganizationsAccess(null)).toBe(false)
    expect(hasAllOrganizationsAccess(undefined)).toBe(false)
    expect(
      hasAllOrganizationsAccess(null, { tenantId: 't1', selectedId: null, filterIds: null, allowedIds: null }),
    ).toBe(false)
    expect(
      hasAllOrganizationsAccess({ tenantId: null, orgId: null, isSuperAdmin: false }),
    ).toBe(false)
    expect(
      hasAllOrganizationsAccess({ tenantId: '   ', orgId: null, isSuperAdmin: false }),
    ).toBe(false)
    expect(
      hasAllOrganizationsAccess(
        { tenantId: 't1', orgId: null, isSuperAdmin: false },
        { tenantId: 't1', selectedId: null, filterIds: [], allowedIds: null },
      ),
    ).toBe(false)
    expect(
      hasAllOrganizationsAccess(
        { tenantId: 't1', orgId: null, isSuperAdmin: false },
        { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
      ),
    ).toBe(false)
  })
})

describe('resolveScheduleRequestScope', () => {
  const baseAuth = { sub: 'u1', tenantId: 't1', orgId: 'o-home', isSuperAdmin: false }
  const req = new Request('http://localhost/api/scheduler/trigger')

  it('resolves multi-organization filterIds and updates scoped auth/selectedOrganizationId', async () => {
    const resolveForRequest = jest.fn(async () => ({
      tenantId: 't1',
      selectedId: 'o-parent',
      filterIds: ['o-parent', 'o-child', 'o-parent'],
      allowedIds: ['o-parent', 'o-child'],
    }))
    const result = await resolveScheduleRequestScope({
      container: { resolve: () => ({ resolveForRequest }) as never },
      auth: baseAuth,
      request: req,
    })

    expect(resolveForRequest).toHaveBeenCalledWith({ auth: baseAuth, request: req })
    expect(result.auth).toMatchObject({ sub: 'u1', tenantId: 't1', orgId: 'o-parent' })
    expect(result.selectedOrganizationId).toBe('o-parent')
    expect(result.organizationIds).toEqual(['o-parent', 'o-child'])
  })

  it('returns null organizationIds for an explicit unrestricted All organizations scope', async () => {
    const resolveForRequest = jest.fn(async () => ({
      tenantId: 't1',
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    }))
    const result = await resolveScheduleRequestScope({
      container: { resolve: () => ({ resolveForRequest }) as never },
      auth: baseAuth,
      request: req,
    })

    expect(result.auth.orgId).toBeNull()
    expect(result.selectedOrganizationId).toBeNull()
    expect(result.organizationIds).toBeNull()
  })

  it('returns an empty organizationIds array for an explicit empty scope', async () => {
    const resolveForRequest = jest.fn(async () => ({
      tenantId: 't1',
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    }))
    const result = await resolveScheduleRequestScope({
      container: { resolve: () => ({ resolveForRequest }) as never },
      auth: baseAuth,
      request: req,
    })

    expect(result.organizationIds).toEqual([])
  })

  it('fails closed to empty organizationIds when filterIds is null and allowedIds is malformed', async () => {
    const resolveForRequest = jest.fn(async () => ({
      tenantId: null,
      selectedId: 'o-home',
      filterIds: null,
    }))
    const result = await resolveScheduleRequestScope({
      container: { resolve: () => ({ resolveForRequest }) as never },
      auth: baseAuth,
      request: req,
    })

    expect(result.auth.tenantId).toBeNull()
    expect(result.organizationIds).toEqual([])
  })

  it('fails closed by throwing when organizationScopeService is missing from the container', async () => {
    await expect(
      resolveScheduleRequestScope({
        container: { resolve: () => ({}) as never },
        auth: baseAuth,
        request: req,
      }),
    ).rejects.toThrow(/organizationScopeService/)
  })
>>>>>>> 0ad04f451c (fix(scheduler): require all-organization access for tenant-wide schedule mutations (#13945) (#14487))
})
