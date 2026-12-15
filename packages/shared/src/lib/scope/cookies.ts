export const SELECTED_ORGANIZATION_COOKIE = 'om_selected_org'
export const SELECTED_TENANT_COOKIE = 'om_selected_tenant'
export const ALL_ORGANIZATIONS_COOKIE_VALUE = '__all__'

export function isAllOrganizationsSelection(value: string | null | undefined): boolean {
  return value === ALL_ORGANIZATIONS_COOKIE_VALUE
}

export function readScopeCookieRaw(header: string | null | undefined, name: string): string | undefined {
  const prefix = `${name}=`
  for (const entry of header?.split(';') ?? []) {
    const cookie = entry.trim()
    if (cookie.startsWith(prefix)) return cookie.slice(prefix.length)
  }
  return undefined
}

export function decodeScopeCookieValue(raw: string | undefined): string | null {
  if (raw === undefined) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function parseSelectedOrganizationCookie(header: string | null | undefined): string | null {
  return decodeScopeCookieValue(readScopeCookieRaw(header, SELECTED_ORGANIZATION_COOKIE)) || null
}

export function parseSelectedTenantCookie(header: string | null | undefined): string | null {
  return decodeScopeCookieValue(readScopeCookieRaw(header, SELECTED_TENANT_COOKIE)) || null
}
