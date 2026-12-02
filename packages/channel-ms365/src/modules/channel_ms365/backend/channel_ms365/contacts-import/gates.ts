import type { ContactsImportStatus, GateCode } from './types'

export type ContactsImportGate =
  | { kind: GateCode; organizationId?: string | null; organizationName?: string | null }
  | { kind: 'crm_permission' }

export function resolveStatusGate(status: ContactsImportStatus): ContactsImportGate | null {
  if (!status.crmAvailable) return { kind: 'crm_unavailable' }
  if (!status.canViewCrm) return { kind: 'crm_permission' }
  if (status.gateCode && status.gateCode !== 'channel_in_other_organization') return { kind: status.gateCode }
  if (!status.channel) return { kind: 'channel_not_connected' }
  if (!status.contactsImportEnabled) return { kind: 'contacts_import_disabled' }
  if (status.channel.status === 'requires_reauth') return { kind: 'reauth_required' }
  if (!status.scopeGranted) return { kind: 'contacts_scope_missing' }
  return null
}

type OrganizationNode = { id?: unknown; name?: unknown; children?: unknown }

export function findOrganizationName(nodes: unknown, organizationId: string): string | null {
  if (!Array.isArray(nodes)) return null
  for (const node of nodes as OrganizationNode[]) {
    if (!node || typeof node !== 'object') continue
    if (node.id === organizationId && typeof node.name === 'string') return node.name
    const nested = findOrganizationName(node.children, organizationId)
    if (nested) return nested
  }
  return null
}
