import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { fetchDealIdsMatchingListFilters } from '../dealFilterIds'

function createCtx(registrations: Record<string, unknown>): CrudCtx {
  return {
    auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
    selectedOrganizationId: 'org-1',
    container: {
      resolve: (key: string) => registrations[key],
      hasRegistration: (key: string) => key in registrations,
    },
  } as unknown as CrudCtx
}

describe('fetchDealIdsMatchingListFilters — record access', () => {
  it('passes the route access subject when a record access hook is registered', async () => {
    const seen: unknown[] = []
    const queryEngine = {
      async query(_entity: string, opts: { accessSubject?: unknown }) {
        seen.push(opts.accessSubject)
        return { items: [{ id: 'deal-1' }], total: 1 }
      },
    }
    const queryHook = { governs: () => true, decide: async () => ({ kind: 'unrestricted' }) }
    const ctx = createCtx({ queryEngine, accessScopeQueryHook: queryHook })

    const ids = await fetchDealIdsMatchingListFilters(ctx, {})

    expect(ids).toEqual(['deal-1'])
    expect(seen[0]).toMatchObject({ kind: 'principal', userId: 'user-1', tenantId: 'tenant-1', effectiveOrganizationId: 'org-1' })
  })

  it('omits the access subject when no record access hook is registered', async () => {
    const seen: Array<Record<string, unknown>> = []
    const queryEngine = {
      async query(_entity: string, opts: Record<string, unknown>) {
        seen.push(opts)
        return { items: [], total: 0 }
      },
    }
    const ctx = createCtx({ queryEngine })

    await fetchDealIdsMatchingListFilters(ctx, {})

    expect('accessSubject' in seen[0]).toBe(false)
  })
})
