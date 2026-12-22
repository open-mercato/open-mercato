/** @jest-environment jsdom */

type ScopeEvents = typeof import('../organizationEvents')

function loadEvents(): ScopeEvents {
  let events!: ScopeEvents
  jest.isolateModules(() => { events = require('../organizationEvents') as ScopeEvents })
  return events
}

describe('organization scope bootstrap', () => {
  beforeEach(() => {
    document.cookie = 'om_selected_org=; Max-Age=0; path=/'
    document.cookie = 'om_selected_tenant=; Max-Age=0; path=/'
  })

  it.each(['organization-one', '__all__'])('does not invalidate the persisted %s scope during switcher hydration', (selectedOrganization) => {
    document.cookie = `om_selected_org=${selectedOrganization}; path=/`
    document.cookie = 'om_selected_tenant=tenant-one; path=/'
    const events = loadEvents()
    const scope = { organizationId: selectedOrganization === '__all__' ? null : selectedOrganization, tenantId: 'tenant-one' }
    expect(events.getCurrentOrganizationScope()).toEqual({ organizationId: null, tenantId: null })
    const listener = jest.fn()
    const unsubscribe = events.subscribeOrganizationScopeChanged(listener)
    try {
      events.emitOrganizationScopeChanged(scope)
      expect(events.getCurrentOrganizationScope()).toEqual(scope)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(events.getCurrentOrganizationScopeVersion()).toBe(0)
      events.emitOrganizationScopeChanged(scope)
      expect(listener).toHaveBeenCalledTimes(1)
      const nextScope = { organizationId: 'organization-two', tenantId: 'tenant-two' }
      events.emitOrganizationScopeChanged(nextScope)
      expect(events.getCurrentOrganizationScope()).toEqual(nextScope)
      expect(events.getCurrentOrganizationScopeVersion()).toBe(1)
      expect(listener).toHaveBeenLastCalledWith(nextScope)
      expect(listener).toHaveBeenCalledTimes(2)
    } finally { unsubscribe() }
  })

  it.each([
    { organizationId: 'organization-two', tenantId: 'tenant-one' },
    { organizationId: 'organization-one', tenantId: 'tenant-two' },
  ])('invalidates cached definitions for an actual selection change to %j', (nextScope) => {
    document.cookie = 'om_selected_org=organization-one; path=/'
    document.cookie = 'om_selected_tenant=tenant-one; path=/'
    const events = loadEvents()
    events.emitOrganizationScopeChanged(nextScope)
    expect(events.getCurrentOrganizationScope()).toEqual(nextScope)
    expect(events.getCurrentOrganizationScopeVersion()).toBe(1)
  })

  it('preserves initial scope discovery when selection cookies are absent', () => {
    const events = loadEvents()
    expect(events.getCurrentOrganizationScope()).toEqual({ organizationId: null, tenantId: null })
    events.emitOrganizationScopeChanged({ organizationId: 'organization-one', tenantId: 'tenant-one' })
    expect(events.getCurrentOrganizationScopeVersion()).toBe(1)
  })

  it('publishes the server-selected initial scope and invalidates only subsequent changes', () => {
    const events = loadEvents()
    const initial = { organizationId: 'organization-one', tenantId: 'tenant-one' }
    const changed = { ...initial, organizationId: 'organization-two' }
    const listener = jest.fn()
    const unsubscribe = events.subscribeOrganizationScopeChanged(listener)
    try {
      events.emitOrganizationScopeChanged(initial, initial)
      expect(listener).toHaveBeenLastCalledWith(initial)
      expect(events.getCurrentOrganizationScopeVersion()).toBe(0)
      events.emitOrganizationScopeChanged(changed, changed)
      expect(listener).toHaveBeenLastCalledWith(changed)
      expect(events.getCurrentOrganizationScopeVersion()).toBe(1)
    } finally { unsubscribe() }
  })

  it.each([
    ['', '', { organizationId: null, tenantId: null }],
    ['organization-one', '', { organizationId: 'organization-one', tenantId: null }],
    ['', 'tenant-one', { organizationId: null, tenantId: 'tenant-one' }],
  ])('handles empty or partial selection cookies %j / %j', (organization, tenant, expected) => {
    document.cookie = `om_selected_org=${organization}; path=/`
    document.cookie = `om_selected_tenant=${tenant}; path=/`
    const events = loadEvents()
    expect(events.getCurrentOrganizationScope()).toEqual({ organizationId: null, tenantId: null })
    events.emitOrganizationScopeChanged(expected)
    expect(events.getCurrentOrganizationScope()).toEqual(expected)
    expect(events.getCurrentOrganizationScopeVersion()).toBe(0)
  })

  it('reads encoded selection cookies without rejecting malformed escapes', () => {
    document.cookie = 'om_selected_org=organization%2Done; path=/'
    document.cookie = 'om_selected_tenant=tenant%bad; path=/'
    const events = loadEvents()
    expect(events.getCurrentOrganizationScope()).toEqual({ organizationId: null, tenantId: null })
    events.emitOrganizationScopeChanged({ organizationId: 'organization-one', tenantId: 'tenant%bad' })
    expect(events.getCurrentOrganizationScope()).toEqual({ organizationId: 'organization-one', tenantId: 'tenant%bad' })
    expect(events.getCurrentOrganizationScopeVersion()).toBe(0)
  })

  it('names the scope a request runs under only when an organization cookie exists', () => {
    const events = loadEvents()
    expect(events.readRequestOrganizationScope()).toBeNull()
    document.cookie = 'om_selected_tenant=tenant-one; path=/'
    expect(events.readRequestOrganizationScope()).toBeNull()
    document.cookie = 'om_selected_org=organization%2Done; path=/'
    expect(events.readRequestOrganizationScope()).toEqual({ organizationId: 'organization-one', tenantId: 'tenant-one' })
    document.cookie = 'om_selected_org=__all__; path=/'
    expect(events.readRequestOrganizationScope()).toEqual({ organizationId: null, tenantId: 'tenant-one' })
    document.cookie = 'om_selected_org=; path=/'
    expect(events.readRequestOrganizationScope()).toEqual({ organizationId: null, tenantId: 'tenant-one' })
  })

  it('reads the persisted tenant cookie even when the organization cookie is absent', () => {
    const events = loadEvents()
    expect(events.readPersistedTenantId()).toBeNull()
    document.cookie = 'om_selected_tenant=tenant%2Done; path=/'
    expect(events.readPersistedTenantId()).toBe('tenant-one')
    document.cookie = 'om_selected_tenant=; path=/'
    expect(events.readPersistedTenantId()).toBeNull()
  })

  it('dispatches cancelable organization scope sync requests only while subscribed', () => {
    const events = loadEvents()
    expect(events.requestOrganizationScopeSync()).toBe(false)
    const onSettled = jest.fn()
    const handler = jest.fn((detail: { onSettled?: (result: { ok: boolean; scope: null }) => void }) => {
      detail.onSettled?.({ ok: true, scope: null })
    })
    const unsubscribe = events.subscribeOrganizationScopeSync(handler)
    try {
      expect(events.requestOrganizationScopeSync({ onSettled })).toBe(true)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(onSettled).toHaveBeenCalledWith({ ok: true, scope: null })
    } finally {
      unsubscribe()
    }
    expect(events.requestOrganizationScopeSync({ onSettled })).toBe(false)
    expect(handler).toHaveBeenCalledTimes(1)
  })
})
