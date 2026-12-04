import { ContactsImportApiError } from '../api'
import { gateFromError, resolveStatusGate } from '../gates'
import type { ContactsImportStatus } from '../types'

function status(overrides: Partial<ContactsImportStatus> = {}): ContactsImportStatus {
  return {
    channel: { id: 'channel-1', email: 'alice@contoso.test', status: 'connected' },
    contactsImportEnabled: true,
    scopeGranted: true,
    crmAvailable: true,
    canViewCrm: true,
    canImport: true,
    canCreateCompanies: true,
    canViewProgress: true,
    canConfigure: false,
    latestImport: null,
    gate: null,
    ...overrides,
  }
}

describe('resolveStatusGate', () => {
  it('is open for a ready caller', () => {
    expect(resolveStatusGate(status())).toBeNull()
  })

  it('uses the server gate', () => {
    expect(resolveStatusGate(status({ gate: { code: 'reauth_required' } }))).toEqual({ kind: 'reauth_required', organizationId: null })
    expect(resolveStatusGate(status({ gate: { code: 'channel_without_organization' } }))).toEqual({
      kind: 'channel_without_organization',
      organizationId: null,
    })
  })

  it('carries the mailbox organization of channel_in_other_organization', () => {
    expect(resolveStatusGate(status({ gate: { code: 'channel_in_other_organization', organizationId: 'org-2' } }))).toEqual({
      kind: 'channel_in_other_organization',
      organizationId: 'org-2',
    })
  })

  it('keeps the CRM gates ahead of the mailbox gates', () => {
    expect(resolveStatusGate(status({ crmAvailable: false, gate: { code: 'crm_unavailable' } }))).toEqual({ kind: 'crm_unavailable' })
    expect(resolveStatusGate(status({ canViewCrm: false, gate: { code: 'reauth_required' } }))).toEqual({ kind: 'crm_permission' })
  })
})

describe('gateFromError', () => {
  it('maps 409 gate codes, including the mailbox organization', () => {
    expect(gateFromError(new ContactsImportApiError(409, { code: 'channel_in_other_organization', organizationId: 'org-2' }))).toEqual({
      kind: 'channel_in_other_organization',
      organizationId: 'org-2',
    })
    expect(gateFromError(new ContactsImportApiError(409, { code: 'contacts_scope_missing' }))).toEqual({
      kind: 'contacts_scope_missing',
      organizationId: null,
    })
  })

  it('maps organization_scope_required to its own gate', () => {
    expect(gateFromError(new ContactsImportApiError(400, { code: 'organization_scope_required' }))).toEqual({
      kind: 'organization_scope_required',
    })
  })

  it('ignores other errors', () => {
    expect(gateFromError(new ContactsImportApiError(409, { code: 'import_in_progress' }))).toBeNull()
    expect(gateFromError(new Error('boom'))).toBeNull()
  })
})
