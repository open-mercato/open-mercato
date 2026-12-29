/** @jest-environment jsdom */

import { act, renderHook } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useIdentifierPreviews } from '../useIdentifierPreviews'

it('accepts only the first matching tenant resolution for an edited draft with a known organization', () => {
  function edit(organization: string, tenant?: string) {
    document.cookie = 'om_selected_org=' + organization
    document.cookie = tenant ? 'om_selected_tenant=' + tenant : 'om_selected_tenant=; max-age=0'
    const { result } = renderHook(() => useIdentifierPreviews())
    act(() => result.current.previews.onInputCapture())
    return () => result.current.previews.isScopeCurrent()
  }

  try {
    const anotherOrganization = edit('another-organization')
    const knownTenant = edit('company-org', 'previous-tenant')
    const draft = edit('company-org')
    expect(draft()).toBe(true)
    document.cookie = 'om_selected_tenant=unconfirmed'
    expect(draft()).toBe(false)
    const selection = { organizationId: 'company-org', tenantId: 'company-tenant' }
    act(() => emitOrganizationScopeChanged(selection))
    expect(draft()).toBe(false)
    document.cookie = 'om_selected_tenant=company-tenant'
    expect(anotherOrganization()).toBe(false)
    expect(knownTenant()).toBe(false)
    expect(draft()).toBe(true)
    document.cookie = 'om_selected_tenant=; max-age=0'
    expect(draft()).toBe(false)
    document.cookie = 'om_selected_tenant=company-tenant'
    act(() => {
      emitOrganizationScopeChanged({ ...selection, organizationId: 'another-organization' })
      emitOrganizationScopeChanged(selection)
    })
    expect(draft()).toBe(false)
  } finally {
    document.cookie = 'om_selected_org=; max-age=0'
    document.cookie = 'om_selected_tenant=; max-age=0'
  }
})
