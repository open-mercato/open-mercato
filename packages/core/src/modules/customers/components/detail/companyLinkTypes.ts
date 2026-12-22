import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export type CompanyLinkDependencyType = 'parent_child' | 'equal'

export const COMPANY_LINK_TYPE_SETTINGS_ANCHOR = 'company-link-types'
export const COMPANY_LINK_TYPE_SETTINGS_ORGANIZATION_PARAM = 'linkTypesOrganizationId'

/** The settings section for relationship types, opened on the given organization when it is known. */
export function companyLinkTypeSettingsHref(organizationId: string | null): string {
  const query = organizationId ? `?${new URLSearchParams({ [COMPANY_LINK_TYPE_SETTINGS_ORGANIZATION_PARAM]: organizationId }).toString()}` : ''
  return `/backend/config/customers${query}#${COMPANY_LINK_TYPE_SETTINGS_ANCHOR}`
}

export type CompanyLinkTypeOption = {
  id: string
  name: string
  dependencyType: CompanyLinkDependencyType
  parentLabel: string | null
  childLabel: string | null
  updatedAt: string | null
  usageCount: number
  organizationId?: string | null
}

export type CompanyLinkRole = 'parent' | 'child' | 'peer'

export type CompanyLinkRow = {
  id: string
  updatedAt: string
  role: CompanyLinkRole
  label: string
  linkType: {
    id: string
    name: string
    dependencyType: CompanyLinkDependencyType
    parentLabel: string | null
    childLabel: string | null
  }
  relatedCompany: { id: string; displayName: string }
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return null
}

function readDependencyType(value: unknown): CompanyLinkDependencyType {
  return value === 'parent_child' ? 'parent_child' : 'equal'
}

export function normalizeCompanyLinkType(raw: Record<string, unknown>): CompanyLinkTypeOption {
  const usage = raw.usageCount
  return {
    id: readString(raw, 'id') ?? '',
    name: readString(raw, 'name') ?? '',
    dependencyType: readDependencyType(raw.dependencyType ?? raw.dependency_type),
    parentLabel: readString(raw, 'parentLabel', 'parent_label'),
    childLabel: readString(raw, 'childLabel', 'child_label'),
    updatedAt: readString(raw, 'updatedAt', 'updated_at'),
    usageCount: typeof usage === 'number' && Number.isFinite(usage) ? usage : 0,
    organizationId: readString(raw, 'organizationId', 'organization_id'),
  }
}

/** `unnamedCompanyLabel` stands in for a name the caller may not see, so the row keeps a readable link. */
export function normalizeCompanyLinkRow(raw: Record<string, unknown>, unnamedCompanyLabel: string): CompanyLinkRow | null {
  const id = readString(raw, 'id')
  const linkType = raw.linkType && typeof raw.linkType === 'object' ? (raw.linkType as Record<string, unknown>) : null
  const related =
    raw.relatedCompany && typeof raw.relatedCompany === 'object' ? (raw.relatedCompany as Record<string, unknown>) : null
  if (!id || !linkType || !related) return null
  const role = raw.role === 'parent' || raw.role === 'child' ? raw.role : 'peer'
  return {
    id,
    updatedAt: readString(raw, 'updatedAt') ?? '',
    role,
    label: readString(raw, 'label') ?? '',
    linkType: {
      id: readString(linkType, 'id') ?? '',
      name: readString(linkType, 'name') ?? '',
      dependencyType: readDependencyType(linkType.dependencyType),
      parentLabel: readString(linkType, 'parentLabel'),
      childLabel: readString(linkType, 'childLabel'),
    },
    relatedCompany: {
      id: readString(related, 'id') ?? '',
      displayName: readString(related, 'displayName')?.trim() || unnamedCompanyLabel,
    },
  }
}

export function readCompanyLinkErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

export function isCompanyLinkRuleRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' && status >= 400 && status < 500
}

export function reportCompanyLinkFailure(code: string, error: unknown): void {
  reportTelemetryError(new Error(`[internal] ${code}`), {
    module: 'customers',
    code,
    attributes: { failure: error instanceof Error ? error.name : typeof error },
  })
}
