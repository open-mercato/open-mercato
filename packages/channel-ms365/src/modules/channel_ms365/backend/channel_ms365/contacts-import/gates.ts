import { isContactsImportApiError } from './api'
import { isGateCode, type ContactsImportStatus, type GateCode } from './types'

export const ORGANIZATION_SCOPE_REQUIRED_CODE = 'organization_scope_required'

export type ContactsImportGate =
  | { kind: GateCode; organizationId?: string | null }
  | { kind: 'crm_permission' }
  | { kind: typeof ORGANIZATION_SCOPE_REQUIRED_CODE }

export function resolveStatusGate(status: ContactsImportStatus): ContactsImportGate | null {
  if (!status.crmAvailable || status.gate?.code === 'crm_unavailable') return { kind: 'crm_unavailable' }
  if (!status.canViewCrm) return { kind: 'crm_permission' }
  if (!status.gate) return null
  return { kind: status.gate.code, organizationId: status.gate.organizationId ?? null }
}

export function gateFromError(error: unknown): ContactsImportGate | null {
  if (!isContactsImportApiError(error)) return null
  if (error.code === ORGANIZATION_SCOPE_REQUIRED_CODE) return { kind: ORGANIZATION_SCOPE_REQUIRED_CODE }
  if (!isGateCode(error.code)) return null
  return { kind: error.code, organizationId: error.body.organizationId ?? null }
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
