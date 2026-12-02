import { resolveStatusGate } from '../gates'
import type { ContactsImportStatus } from '../types'

function status(overrides: Partial<ContactsImportStatus> = {}): ContactsImportStatus {
  return {
    channel: { id: 'channel-1', email: 'alice@contoso.test', status: 'connected' },
    contactsImportEnabled: true,
    scopeGranted: true,
    gateCode: null,
    crmAvailable: true,
    canViewCrm: true,
    canImport: true,
    canCreateCompanies: true,
    canViewProgress: true,
    activeImport: null,
    ...overrides,
  }
}

describe('resolveStatusGate', () => {
  it('is open for a ready caller', () => {
    expect(resolveStatusGate(status())).toBeNull()
  })

  it('prefers the server gate code, so missing credentials ask for a reconnect', () => {
    expect(resolveStatusGate(status({ scopeGranted: false, gateCode: 'reauth_required' }))).toEqual({ kind: 'reauth_required' })
  })

  it('keeps CRM gates ahead of the server gate code', () => {
    expect(resolveStatusGate(status({ crmAvailable: false, gateCode: 'reauth_required' }))).toEqual({ kind: 'crm_unavailable' })
  })

  it('falls back to the status flags when the server sends no gate code', () => {
    expect(resolveStatusGate(status({ gateCode: undefined, scopeGranted: false }))).toEqual({ kind: 'contacts_scope_missing' })
    expect(resolveStatusGate(status({ gateCode: undefined, channel: { id: 'c', email: null, status: 'requires_reauth' } }))).toEqual({ kind: 'reauth_required' })
  })
})
